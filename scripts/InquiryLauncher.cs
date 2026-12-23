using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Windows.Forms;

internal static class InquiryLauncher
{
    [STAThread]
    private static int Main()
    {
        try
        {
            string workbench;
            using (var settings = new StreamReader(Assembly.GetExecutingAssembly().GetManifestResourceStream("LauncherPaths")))
            {
                workbench = settings.ReadLine();
            }

            var script = Path.Combine(workbench, "scripts", "Start-InquiryDesktop.ps1");
            if (!File.Exists(script))
                throw new FileNotFoundException("找不到工作台项目。移动项目后需要重新生成桌面启动器。", script);

            var start = new ProcessStartInfo
            {
                FileName = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe"),
                Arguments = "-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File \"" + script + "\"",
                WorkingDirectory = workbench,
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            using (var process = Process.Start(start))
            {
                var output = process.StandardOutput.ReadToEndAsync();
                var errors = process.StandardError.ReadToEndAsync();
                process.WaitForExit();
                if (process.ExitCode != 0)
                {
                    var details = errors.Result.Trim();
                    if (string.IsNullOrEmpty(details)) details = output.Result.Trim();
                    throw new InvalidOperationException(details);
                }
            }
            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "询盘工作台启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
