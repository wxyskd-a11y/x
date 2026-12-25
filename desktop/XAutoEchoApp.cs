using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace XAutoEchoDesktop
{
    static class Program
    {
        private const string MutexName = "Local\\XAutoEchoDesktopAppSingleInstance";
        private const int DefaultPort = 3847;

        [STAThread]
        static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            string appRoot = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    // 已在运行：直接唤起独立应用窗口
                    LaunchAppWindow(appRoot, DefaultPort);
                    return;
                }

                Application.Run(new TrayHostContext(appRoot, DefaultPort));
            }
        }

        internal static string FindChromiumAppBrowser()
        {
            string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);

            string[] candidates = new string[]
            {
                Path.Combine(pf86, @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(pf, @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(pf, @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(pf86, @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(localApp, @"Google\Chrome\Application\chrome.exe")
            };

            foreach (string path in candidates)
            {
                if (!string.IsNullOrEmpty(path) && File.Exists(path))
                {
                    return path;
                }
            }
            return null;
        }

        internal static void LaunchAppWindow(string appRoot, int port)
        {
            string url = "http://127.0.0.1:" + port;
            string browser = FindChromiumAppBrowser();
            try
            {
                if (!string.IsNullOrEmpty(browser))
                {
                    string profileDir = Path.Combine(appRoot, "data", "app_profile");
                    Directory.CreateDirectory(profileDir);
                    string browserArgs = string.Format(
                        "--app={0} --user-data-dir=\"{1}\" --window-size=1180,840 --disable-features=msEdgeSidebarV2",
                        url,
                        profileDir
                    );
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = browser,
                        Arguments = browserArgs,
                        UseShellExecute = false
                    });
                }
                else
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = url,
                        UseShellExecute = true
                    });
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("无法打开应用窗口：" + ex.Message, "X-Auto-Echo", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }
    }

    class TrayHostContext : ApplicationContext
    {
        private readonly string _appRoot;
        private readonly int _port;
        private readonly NotifyIcon _trayIcon;
        private readonly ToolStripMenuItem _autoStartItem;
        private Process _nodeProcess;
        private bool _exiting;

        private const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunRegName = "X-Auto-Echo";

        public TrayHostContext(string appRoot, int port)
        {
            _appRoot = appRoot;
            _port = port;

            Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            if (appIcon == null)
            {
                appIcon = SystemIcons.Application;
            }

            ContextMenuStrip menu = new ContextMenuStrip();
            ToolStripMenuItem openItem = new ToolStripMenuItem("📻 打开 X-Auto-Echo 主窗口", null, (s, e) => OpenMainWindow());
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);

            ToolStripMenuItem quickAddItem = new ToolStripMenuItem("⚡ 快速记一条素材...", null, (s, e) => ShowQuickAddDialog());
            ToolStripMenuItem copyLanItem = new ToolStripMenuItem("📱 复制手机局域网地址", null, (s, e) => CopyLanAddress());
            ToolStripMenuItem openReportItem = new ToolStripMenuItem("📊 打开离线复盘看板", null, (s, e) => OpenDashboardReport());
            ToolStripMenuItem restartItem = new ToolStripMenuItem("🔄 重启后台引擎", null, (s, e) => RestartBackend(true));

            _autoStartItem = new ToolStripMenuItem("🚀 开机自动启动", null, (s, e) => ToggleAutoStart());
            _autoStartItem.Checked = IsAutoStartEnabled();

            ToolStripMenuItem exitItem = new ToolStripMenuItem("❌ 完全退出 X-Auto-Echo", null, (s, e) => ExitAll());

            menu.Items.Add(openItem);
            menu.Items.Add(quickAddItem);
            menu.Items.Add(copyLanItem);
            menu.Items.Add(openReportItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(restartItem);
            menu.Items.Add(_autoStartItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            _trayIcon = new NotifyIcon
            {
                Icon = appIcon,
                Text = "X-Auto-Echo 桌面创作与复盘助手",
                ContextMenuStrip = menu,
                Visible = true
            };
            _trayIcon.DoubleClick += (s, e) => OpenMainWindow();

            StartBackendAndOpen();
        }

        private void StartBackendAndOpen()
        {
            ThreadPool.QueueUserWorkItem(_ =>
            {
                if (!IsServerAlive())
                {
                    StartNodeServer();
                }
                bool ready = WaitForServerReady(8000);
                if (ready)
                {
                    Program.LaunchAppWindow(_appRoot, _port);
                    ShowBalloon("X-Auto-Echo 已就绪", "后台常驻运行中（支持手机同一 Wi-Fi 登录访问），双击托盘图标可随时唤出。");
                }
                else
                {
                    ShowBalloon("X-Auto-Echo 启动异常", "未能连接到本地 Node 引擎，请查看 logs\\desktop_app.log。");
                }
            });
        }

        private void StartNodeServer()
        {
            StopNodeServer();
            try
            {
                string logDir = Path.Combine(_appRoot, "logs");
                Directory.CreateDirectory(logDir);
                string logPath = Path.Combine(logDir, "desktop_app.log");

                ProcessStartInfo psi = new ProcessStartInfo
                {
                    FileName = "node.exe",
                    Arguments = "src/studio.js --lan --port " + _port,
                    WorkingDirectory = _appRoot,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };

                Process proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                proc.OutputDataReceived += (s, e) =>
                {
                    if (!string.IsNullOrEmpty(e.Data))
                    {
                        AppendLog(logPath, "[OUT] " + e.Data);
                    }
                };
                proc.ErrorDataReceived += (s, e) =>
                {
                    if (!string.IsNullOrEmpty(e.Data))
                    {
                        AppendLog(logPath, "[ERR] " + e.Data);
                    }
                };
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _nodeProcess = proc;
            }
            catch (Exception ex)
            {
                MessageBox.Show("启动 Node 后台失败（请确认已安装 Node.js 18+）：" + ex.Message, "X-Auto-Echo", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private void StopNodeServer()
        {
            if (_nodeProcess != null)
            {
                try
                {
                    if (!_nodeProcess.HasExited)
                    {
                        _nodeProcess.Kill();
                        _nodeProcess.WaitForExit(2000);
                    }
                }
                catch { }
                finally
                {
                    try { _nodeProcess.Dispose(); } catch { }
                    _nodeProcess = null;
                }
            }
        }

        private void RestartBackend(bool notify)
        {
            ThreadPool.QueueUserWorkItem(_ =>
            {
                StopNodeServer();
                Thread.Sleep(300);
                StartNodeServer();
                bool ok = WaitForServerReady(8000);
                if (notify)
                {
                    ShowBalloon("X-Auto-Echo", ok ? "后台引擎已重启就绪。" : "后台引擎重启失败，请检查 logs\\desktop_app.log。");
                }
            });
        }

        private bool IsServerAlive()
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + _port + "/api/auth/status");
                req.Timeout = 800;
                req.Method = "GET";
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return resp.StatusCode == HttpStatusCode.OK;
                }
            }
            catch
            {
                return false;
            }
        }

        private bool WaitForServerReady(int timeoutMs)
        {
            Stopwatch sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (IsServerAlive()) return true;
                Thread.Sleep(200);
            }
            return false;
        }

        private void OpenMainWindow()
        {
            if (!IsServerAlive())
            {
                StartBackendAndOpen();
                return;
            }
            Program.LaunchAppWindow(_appRoot, _port);
        }

        private void ShowQuickAddDialog()
        {
            using (Form dlg = new Form())
            {
                dlg.Text = "⚡ X-Auto-Echo 快速记一条";
                dlg.Size = new Size(480, 270);
                dlg.StartPosition = FormStartPosition.CenterScreen;
                dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
                dlg.MaximizeBox = false;
                dlg.MinimizeBox = false;
                dlg.TopMost = true;
                dlg.BackColor = Color.FromArgb(15, 22, 30);
                dlg.ForeColor = Color.FromArgb(231, 233, 234);

                Label lbl = new Label
                {
                    Text = "扔一句大白话灵感（直接存进 data/ideas.json）：",
                    Location = new Point(16, 14),
                    AutoSize = true
                };

                TextBox txt = new TextBox
                {
                    Location = new Point(16, 40),
                    Size = new Size(432, 100),
                    Multiline = true,
                    AcceptsReturn = true,
                    BackColor = Color.FromArgb(20, 29, 38),
                    ForeColor = Color.White,
                    Font = new Font("Microsoft YaHei UI", 10f)
                };

                Label catLbl = new Label
                {
                    Text = "分类：",
                    Location = new Point(16, 154),
                    AutoSize = true
                };

                ComboBox catBox = new ComboBox
                {
                    Location = new Point(62, 150),
                    Size = new Size(140, 26),
                    DropDownStyle = ComboBoxStyle.DropDownList
                };
                catBox.Items.AddRange(new object[] { "踩坑避雷", "开发实录", "AI 工作流", "日常吐槽", "个人观点" });
                catBox.SelectedIndex = 0;

                CheckBox draftChk = new CheckBox
                {
                    Text = "先存草稿 (draft)",
                    Location = new Point(220, 153),
                    AutoSize = true
                };

                Button saveBtn = new Button
                {
                    Text = "存入素材库",
                    Location = new Point(342, 188),
                    Size = new Size(106, 32),
                    BackColor = Color.FromArgb(29, 155, 240),
                    ForeColor = Color.White,
                    FlatStyle = FlatStyle.Flat
                };
                saveBtn.FlatAppearance.BorderSize = 0;

                saveBtn.Click += (s, e) =>
                {
                    string idea = txt.Text.Trim();
                    if (string.IsNullOrEmpty(idea))
                    {
                        MessageBox.Show("请先输入想法内容。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
                        return;
                    }
                    string category = catBox.SelectedItem.ToString();
                    string draftArg = draftChk.Checked ? " --draft" : "";
                    string escapedIdea = idea.Replace("\"", "\\\"").Replace("\r\n", " ").Replace("\n", " ");

                    try
                    {
                        ProcessStartInfo psi = new ProcessStartInfo
                        {
                            FileName = "node.exe",
                            Arguments = string.Format("src/run.js --add \"{0}\" --category \"{1}\"{2}", escapedIdea, category, draftArg),
                            WorkingDirectory = _appRoot,
                            UseShellExecute = false,
                            CreateNoWindow = true,
                            RedirectStandardOutput = true,
                            RedirectStandardError = true,
                            StandardOutputEncoding = Encoding.UTF8,
                            StandardErrorEncoding = Encoding.UTF8
                        };
                        using (Process p = Process.Start(psi))
                        {
                            string outText = p.StandardOutput.ReadToEnd();
                            string errText = p.StandardError.ReadToEnd();
                            p.WaitForExit(5000);
                            if (p.ExitCode == 0)
                            {
                                ShowBalloon("已存入素材库", idea.Length > 40 ? idea.Substring(0, 40) + "..." : idea);
                                dlg.Close();
                            }
                            else
                            {
                                MessageBox.Show("写入失败：" + errText + outText, "X-Auto-Echo", MessageBoxButtons.OK, MessageBoxIcon.Error);
                            }
                        }
                    }
                    catch (Exception ex)
                    {
                        MessageBox.Show("执行失败：" + ex.Message, "X-Auto-Echo", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }
                };

                dlg.Controls.Add(lbl);
                dlg.Controls.Add(txt);
                dlg.Controls.Add(catLbl);
                dlg.Controls.Add(catBox);
                dlg.Controls.Add(draftChk);
                dlg.Controls.Add(saveBtn);
                dlg.ShowDialog();
            }
        }

        private void CopyLanAddress()
        {
            List<string> ips = new List<string>();
            foreach (NetworkInterface ni in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (ni.OperationalStatus != OperationalStatus.Up) continue;
                if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                foreach (UnicastIPAddressInformation ua in ni.GetIPProperties().UnicastAddresses)
                {
                    if (ua.Address.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(ua.Address))
                    {
                        ips.Add("http://" + ua.Address.ToString() + ":" + _port);
                    }
                }
            }

            if (ips.Count == 0)
            {
                ShowBalloon("未找到局域网地址", "请确认电脑已连接 Wi-Fi 或局域网。");
                return;
            }

            string text = string.Join(Environment.NewLine, ips.ToArray());
            Clipboard.SetText(ips[0]);
            ShowBalloon("已复制手机访问地址", ips[0] + "\n手机同一 Wi-Fi 打开并输入你的账号密码即可（30天免重登）。");
        }

        private void OpenDashboardReport()
        {
            string formalHtml = Path.Combine(_appRoot, "reports", "dashboard.html");
            string sandboxHtml = Path.Combine(_appRoot, "data", "sandbox", "reports", "dashboard.html");
            string target = File.Exists(formalHtml) ? formalHtml : (File.Exists(sandboxHtml) ? sandboxHtml : null);
            if (target == null)
            {
                ShowBalloon("暂无离线看板", "请先导入真实 CSV 并生成一次周报。");
                return;
            }
            Process.Start(new ProcessStartInfo { FileName = target, UseShellExecute = true });
        }

        private bool IsAutoStartEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegKey, false))
                {
                    return key != null && key.GetValue(RunRegName) != null;
                }
            }
            catch
            {
                return false;
            }
        }

        private void ToggleAutoStart()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegKey, true))
                {
                    if (key == null) return;
                    if (IsAutoStartEnabled())
                    {
                        key.DeleteValue(RunRegName, false);
                        _autoStartItem.Checked = false;
                        ShowBalloon("已关闭开机自启", "X-Auto-Echo 将不再随 Windows 启动。");
                    }
                    else
                    {
                        key.SetValue(RunRegName, "\"" + Application.ExecutablePath + "\"");
                        _autoStartItem.Checked = true;
                        ShowBalloon("已开启开机自启", "下次开机将自动在托盘后台启动。");
                    }
                }
            }
            catch (Exception ex)
            {
                MessageBox.Show("修改开机自启失败：" + ex.Message, "X-Auto-Echo", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void ShowBalloon(string title, string text)
        {
            try
            {
                _trayIcon.BalloonTipTitle = title;
                _trayIcon.BalloonTipText = text;
                _trayIcon.ShowBalloonTip(3000);
            }
            catch { }
        }

        private static void AppendLog(string logPath, string line)
        {
            try
            {
                File.AppendAllText(logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }

        private void ExitAll()
        {
            if (_exiting) return;
            _exiting = true;
            _trayIcon.Visible = false;
            _trayIcon.Dispose();
            StopNodeServer();
            Application.Exit();
        }
    }
}
