using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;

static class Program
{
    static string logPath = "";

    [STAThread]
    static int Main(string[] args)
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory;
        string electron = Path.Combine(dir, "用户操作模拟台-electron.exe");
        string inheritedRunAsNode = Environment.GetEnvironmentVariable("ELECTRON_RUN_AS_NODE");
        try
        {
            logPath = ResolveLogPath();
            WriteLog("===== launcher start =====");
            WriteLog("electron=" + electron + " exists=" + File.Exists(electron));
            WriteLog("ELECTRON_RUN_AS_NODE=" + (inheritedRunAsNode ?? "") + " TEST_ASSISTANT_USER_DATA=" + (Environment.GetEnvironmentVariable("TEST_ASSISTANT_USER_DATA") ?? ""));
            if (!string.IsNullOrEmpty(logPath)) Environment.SetEnvironmentVariable("TEST_ASSISTANT_LAUNCHER_LOG", logPath);
        }
        catch (Exception logError)
        {
            WriteLog("launcher logging setup failed: " + logError.Message);
        }
        if (!File.Exists(electron))
        {
            WriteLog("ERROR electron executable not found: " + electron);
            ShowFailure("找不到 Electron 主程序：" + electron);
            return 1;
        }
        Environment.SetEnvironmentVariable("ELECTRON_RUN_AS_NODE", null);
        string appDataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "UserOperationAssistant");
        bool restricted = !string.IsNullOrEmpty(inheritedRunAsNode) || !CanCreateFile(appDataDir);
        StringBuilder arguments = new StringBuilder();
        if (restricted) arguments.Append("--no-sandbox ");
        foreach (string arg in args) arguments.Append(Quote(arg)).Append(' ');
        ProcessStartInfo start = new ProcessStartInfo(electron, arguments.ToString().Trim());
        start.UseShellExecute = false;
        start.WorkingDirectory = dir;
        try
        {
            WriteLog("launching electron: restricted=" + restricted + " args=" + arguments.ToString().Trim());
            Process child = Process.Start(start);
            WriteLog("electron launched pid=" + (child != null ? child.Id.ToString() : "null"));
            return 0;
        }
        catch (Exception error)
        {
            WriteLog("ERROR launch failed: " + error.ToString());
            ShowFailure("启动失败：" + error.Message);
            return 1;
        }
    }

    static void ShowFailure(string message)
    {
        string detail = message + "\n\n日志文件：" + (string.IsNullOrEmpty(logPath) ? "(无法写入日志)" : logPath);
        MessageBox.Show(detail, "用户操作模拟台启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }

    static string ResolveLogPath()
    {
        string forced = (Environment.GetEnvironmentVariable("TEST_ASSISTANT_USER_DATA") ?? "").Trim();
        string[] dirs = new string[] {
            forced,
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "UserOperationAssistant"),
            Path.GetTempPath()
        };
        foreach (string dir in dirs)
        {
            if (string.IsNullOrEmpty(dir)) continue;
            try
            {
                Directory.CreateDirectory(dir);
                string candidate = Path.Combine(dir, "launcher.log");
                using (FileStream stream = new FileStream(candidate, FileMode.Append, FileAccess.Write, FileShare.ReadWrite)) { }
                return candidate;
            }
            catch { }
        }
        return "";
    }

    static void WriteLog(string message)
    {
        if (string.IsNullOrEmpty(logPath)) return;
        try
        {
            string line = "[" + DateTime.UtcNow.ToString("o") + "] " + message + Environment.NewLine;
            File.AppendAllText(logPath, line, new UTF8Encoding(false));
        }
        catch { }
    }

    static bool CanCreateFile(string dir)
    {
        try
        {
            Directory.CreateDirectory(dir);
            string probe = Path.Combine(dir, ".launcher-probe-" + Process.GetCurrentProcess().Id);
            File.WriteAllText(probe, "ok");
            File.Delete(probe);
            return true;
        }
        catch { return false; }
    }

    static string Quote(string arg)
    {
        if (arg.Length == 0) return "\"\"";
        StringBuilder result = new StringBuilder();
        result.Append('\"');
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\') backslashes++;
            else if (c == '\"')
            {
                result.Append('\\', backslashes * 2 + 1);
                result.Append('\"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0) { result.Append('\\', backslashes); backslashes = 0; }
                result.Append(c);
            }
        }
        if (backslashes > 0) result.Append('\\', backslashes * 2);
        result.Append('\"');
        return result.ToString();
    }
}
