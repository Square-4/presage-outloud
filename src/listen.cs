// listen.cs: Speak mode's word check. Uses the speech recognizer that ships with Windows
// (System.Speech), offline: audio is matched in memory against the deck's answers and dropped.
// Nothing is recorded, saved or sent. Started by main.js only after "Speak" is chosen.
// Talks to main.js in JSON lines (stdin: commands, stdout: results).
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Speech.AudioFormat;
using System.Speech.Recognition;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

public static class OutLoudListener
{
    static readonly object Gate = new object();
    static SpeechRecognitionEngine rec;
    static volatile bool running;
    static readonly ManualResetEvent idle = new ManualResetEvent(true);
    static int levelMax;

    static void Say(Dictionary<string, object> o)
    {
        string line = new JavaScriptSerializer().Serialize(o);
        lock (Gate) { Console.Out.WriteLine(line); Console.Out.Flush(); }
    }
    static Dictionary<string, object> Msg(string kind, params object[] kv)
    {
        var d = new Dictionary<string, object>(); d["k"] = kind;
        for (int i = 0; i + 1 < kv.Length; i += 2) d[(string)kv[i]] = kv[i + 1];
        return d;
    }

    // English of any region will do; prefer the one that matches Windows.
    public static SpeechRecognitionEngine Create()
    {
        RecognizerInfo best = null;
        foreach (RecognizerInfo r in SpeechRecognitionEngine.InstalledRecognizers())
        {
            if (r.Culture.TwoLetterISOLanguageName != "en") continue;
            if (best == null || r.Culture.Name == CultureInfo.CurrentUICulture.Name) best = r;
        }
        return best == null ? null : new SpeechRecognitionEngine(best);
    }

    // One grammar per answer; "*" holds everyday words that compete with them. The deck's other
    // answers are rivals too. (Free dictation as the rival missed more right answers.)
    public static void Load(SpeechRecognitionEngine e, IDictionary<string, List<string>> answers)
    {
        e.UnloadAllGrammars();
        var lead = new Choices("the", "a", "an", "in the", "it's the", "it is the", "it's", "it is", "that's the", "um", "uh", "the answer is", "I think it's");
        foreach (var a in answers)
        {
            var gb = new GrammarBuilder(); gb.Culture = e.RecognizerInfo.Culture;
            gb.Append(new GrammarBuilder(lead), 0, 1);
            gb.Append(new Choices(a.Value.ToArray()));
            var g = new Grammar(gb); g.Name = a.Key;
            e.LoadGrammar(g);
        }
    }

    static double UnixMs(DateTime t) { return (t.ToUniversalTime() - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }

    static void Report(string kind, RecognitionResult r)
    {
        if (r == null || r.Audio == null) return;
        var alts = new List<object>();
        foreach (RecognizedPhrase p in r.Alternates)
        {
            alts.Add(new object[] { p.Grammar == null ? "*" : p.Grammar.Name, Math.Round(p.Confidence, 3), p.Text });
            if (alts.Count >= 5) break;
        }
        // When was it said? Count back from now by how far the audio has moved on since.
        double since = (rec.AudioPosition - r.Audio.AudioPosition - r.Audio.Duration).TotalMilliseconds;
        if (since < 0 || since > 8000) since = 600;
        Say(Msg(kind, "start", UnixMs(DateTime.Now) - since - r.Audio.Duration.TotalMilliseconds, "ms", r.Audio.Duration.TotalMilliseconds, "alts", alts));
    }

    // Ends listening and lets go of the microphone. If that ever fails, end the whole process:
    // the microphone must not stay open.
    static void Release()
    {
        try
        {
            if (running) { rec.RecognizeAsyncCancel(); if (!idle.WaitOne(3000)) throw new TimeoutException(); }
            running = false;
            rec.SetInputToNull();
        }
        catch { Say(Msg("stopped", "by", "exit")); Environment.Exit(0); }
    }

    public static int Run(string wav)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        try { rec = Create(); } catch (Exception ex) { Say(Msg("error", "name", "NoRecognizer", "message", ex.Message)); return 1; }
        if (rec == null) { Say(Msg("error", "name", "NoRecognizer", "message", "Windows has no English speech recognizer installed")); return 1; }
        // Don't let Windows learn from (and so keep anything about) this voice.
        foreach (string k in new[] { "AdaptationOn", "PersistedBackgroundAdaptation" }) { try { rec.UpdateRecognizerSetting(k, 0); } catch { } }
        rec.EndSilenceTimeout = TimeSpan.FromMilliseconds(450);
        rec.EndSilenceTimeoutAmbiguous = TimeSpan.FromMilliseconds(650);
        rec.BabbleTimeout = TimeSpan.Zero;
        rec.SpeechRecognized += delegate(object s, SpeechRecognizedEventArgs e) { Report("heard", e.Result); };
        rec.SpeechRecognitionRejected += delegate(object s, SpeechRecognitionRejectedEventArgs e) { Report("unclear", e.Result); };
        rec.SpeechDetected += delegate { Say(Msg("sound")); };
        rec.RecognizeCompleted += delegate { idle.Set(); };
        rec.AudioLevelUpdated += delegate(object s, AudioLevelUpdatedEventArgs e) { if (e.AudioLevel > levelMax) levelMax = e.AudioLevel; };
        Timer level = new Timer(delegate { if (running) { int v = Math.Max(levelMax, rec.AudioLevel); levelMax = 0; Say(Msg("level", "v", v)); } }, null, 200, 200);
        Say(Msg("ready", "culture", rec.RecognizerInfo.Culture.Name));
        var js = new JavaScriptSerializer();
        string line;
        while ((line = Console.In.ReadLine()) != null) // main.js closing the pipe ends this process
        {
            try
            {
                var m = js.Deserialize<Dictionary<string, object>>(line);
                string cmd = (string)m["cmd"];
                if (cmd == "start")
                {
                    Release();
                    var answers = new Dictionary<string, List<string>>();
                    foreach (var kv in (Dictionary<string, object>)m["answers"])
                    {
                        var l = new List<string>(); foreach (object o in (System.Collections.IEnumerable)kv.Value) l.Add((string)o);
                        if (l.Count > 0) answers[kv.Key] = l;
                    }
                    Load(rec, answers);
                    if (string.IsNullOrEmpty(wav)) rec.SetInputToDefaultAudioDevice();
                    else rec.SetInputToAudioStream(new PacedWav(wav), new SpeechAudioFormatInfo(16000, AudioBitsPerSample.Sixteen, AudioChannel.Mono));
                    idle.Reset();
                    rec.RecognizeAsync(RecognizeMode.Multiple);
                    running = true;
                    Say(Msg("listening", "answers", answers.Count));
                }
                else if (cmd == "stop")
                {
                    Release();
                    Say(Msg("stopped"));
                }
                else if (cmd == "quit") break;
            }
            catch (Exception ex) { running = false; idle.Set(); Say(Msg("error", "name", ex is InvalidOperationException ? "NoMicrophone" : ex.GetType().Name, "message", ex.Message)); }
        }
        level.Dispose();
        try { rec.RecognizeAsyncCancel(); rec.Dispose(); } catch { }
        return 0;
    }
}

// Development only: a 16 kHz mono WAV file played at normal speed stands in for the microphone.
public class PacedWav : Stream
{
    readonly byte[] data; long pos; readonly System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
    public PacedWav(string path) { byte[] all = File.ReadAllBytes(path); data = new byte[all.Length - 44]; Array.Copy(all, 44, data, 0, data.Length); }
    public override int Read(byte[] b, int off, int count)
    {
        while (pos + count > clock.ElapsedMilliseconds * 32) Thread.Sleep(10);
        int n = 0;
        for (; n < count; n++) { b[off + n] = pos < data.Length ? data[pos] : (byte)0; pos++; }
        return n;
    }
    public override bool CanRead { get { return true; } }
    public override bool CanSeek { get { return false; } }
    public override bool CanWrite { get { return false; } }
    public override long Length { get { return long.MaxValue; } }
    public override long Position { get { return pos; } set { } }
    public override void Flush() { }
    public override long Seek(long o, SeekOrigin s) { return pos; }
    public override void SetLength(long v) { }
    public override void Write(byte[] b, int o, int c) { }
}
