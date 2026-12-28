// Seramet.exe: Seramet in its own window on Windows (docs/hybrid/phase-5/WINDOWS_INSTALLER.md).
//
// It shows the same Seramet as the browser, through the WebView2 engine that comes with Windows.
// The first time a person opens it, it asks whether to pin it, open it at sign-in and allow
// location. It holds no business data or secrets of its own.
//
// Built by scripts/build-windows-app.mjs with the C# 5 compiler that comes with Windows.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Seramet")]
[assembly: AssemblyProduct("Seramet")]
[assembly: AssemblyCompany("Seramet")]
// Without this Windows runs the app with .NET 4.0's older screen-reader support.
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.7.2")]

namespace Seramet
{
    static class Program
    {
        [STAThread]
        static void Main()
        {
            bool first;
            using (var only = new Mutex(true, @"Local\SerametApp", out first))
            using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\SerametAppShow"))
            {
                if (!first)
                {
                    // Already open: bring that window forward instead of opening a second one.
                    show.Set();
                    return;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                bool pin = false;
                if (!Settings.SetUp)
                {
                    using (var setup = new SetupWindow())
                    {
                        if (setup.ShowDialog() != DialogResult.OK) return;
                        pin = setup.Pin;
                    }
                }
                Application.Run(new MainWindow(show, pin));
                GC.KeepAlive(only);
            }
        }
    }

    /// <summary>This person's choices, and the address the installer set for the whole PC.</summary>
    static class Settings
    {
        const string Mine = @"HKEY_CURRENT_USER\Software\Seramet\App";
        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

        public static readonly string Folder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Seramet", "App");

        public static bool SetUp
        {
            get { return (Registry.GetValue(Mine, "SetUp", 0) as int?) == 1; }
            set { Registry.SetValue(Mine, "SetUp", value ? 1 : 0, RegistryValueKind.DWord); }
        }

        public static bool Location
        {
            get { return (Registry.GetValue(Mine, "Location", 0) as int?) == 1; }
            set { Registry.SetValue(Mine, "Location", value ? 1 : 0, RegistryValueKind.DWord); }
        }

        public static bool OpenAtSignIn
        {
            set
            {
                using (var key = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (value) key.SetValue("Seramet", "\"" + Application.ExecutablePath + "\"");
                    else key.DeleteValue("Seramet", false);
                }
            }
        }

        /// <summary>Written by configure-runtime.ps1; only an administrator can change it.</summary>
        public static Uri Address
        {
            get
            {
                Uri address;
                var text = Registry.GetValue(@"HKEY_LOCAL_MACHINE\Software\Seramet", "AppUrl", null) as string;
                if (Uri.TryCreate(text, UriKind.Absolute, out address) &&
                    (address.Scheme == Uri.UriSchemeHttps || address.IsLoopback)) return address;
                return new Uri("https://pos.seramet.co.ke");
            }
        }

        /// <summary>A short record for support: what happened, never what anyone typed or saw.</summary>
        public static void Log(string line)
        {
            try
            {
                Directory.CreateDirectory(Folder);
                var file = Path.Combine(Folder, "app.log");
                if (File.Exists(file) && new FileInfo(file).Length > 256 * 1024) File.Delete(file);
                File.AppendAllText(file, DateTime.UtcNow.ToString("s") + "Z " + line + Environment.NewLine);
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    /// <summary>Asked once per person, the first time Seramet opens.</summary>
    sealed class SetupWindow : Form
    {
        static readonly Color Brand = Color.FromArgb(0x14, 0x7d, 0x64);
        static readonly Color Quiet = Color.FromArgb(0x5b, 0x66, 0x72);
        readonly CheckBox pin;
        readonly CheckBox signIn;
        readonly CheckBox location;

        public bool Pin { get { return pin.Checked; } }

        public SetupWindow()
        {
            SuspendLayout();
            Text = "Seramet";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            Font = new Font("Segoe UI", 10F);
            BackColor = Color.White;
            ForeColor = Color.FromArgb(0x15, 0x1a, 0x1f);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ShowInTaskbar = true;
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleDimensions = new SizeF(96F, 96F);
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;
            Padding = new Padding(28, 24, 28, 24);

            var rows = new FlowLayoutPanel
            {
                FlowDirection = FlowDirection.TopDown,
                WrapContents = false,
                AutoSize = true,
                AutoSizeMode = AutoSizeMode.GrowAndShrink,
                Location = new Point(28, 24)
            };
            rows.Controls.Add(new PictureBox
            {
                Image = new Icon(Icon, 48, 48).ToBitmap(),
                SizeMode = PictureBoxSizeMode.Zoom,
                Size = new Size(48, 48),
                Margin = new Padding(0, 0, 0, 12)
            });
            rows.Controls.Add(Line("Welcome to Seramet", 16F, FontStyle.Bold, ForeColor, 0, 2));
            rows.Controls.Add(Line("Choose how Seramet works on this PC.", 10F, FontStyle.Regular, Quiet, 0, 16));
            pin = TaskbarPin.Available()
                ? Choice(rows, "Pin to the taskbar", "Keeps Seramet one click away. Windows may ask you to confirm.", true)
                : Choice(rows, "Show me how to pin it to the taskbar", "Keeps Seramet one click away. Windows only lets you do this yourself.", true);
            signIn = Choice(rows, "Open when I sign in to Windows", "Good for a till that is always in use.", false);
            location = Choice(rows, "Allow location", "Confirms staff are at the branch when they clock in. If this is off, Seramet asks when it needs it.", false);

            var open = new Button
            {
                Text = "Open Seramet",
                DialogResult = DialogResult.OK,
                AutoSize = false,
                Size = new Size(400, 42),
                BackColor = Brand,
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 10F, FontStyle.Bold),
                Margin = new Padding(0, 8, 0, 0)
            };
            open.FlatAppearance.BorderSize = 0;
            open.Click += delegate { Save(); };
            rows.Controls.Add(open);
            Controls.Add(rows);
            AcceptButton = open;
            ActiveControl = open;
            ResumeLayout(true);
        }

        static Label Line(string text, float size, FontStyle style, Color colour, int left, int below)
        {
            return new Label
            {
                Text = text,
                AutoSize = true,
                MaximumSize = new Size(400 - left, 0),
                Font = new Font("Segoe UI", size, style),
                ForeColor = colour,
                Margin = new Padding(left, 0, 0, below)
            };
        }

        static CheckBox Choice(FlowLayoutPanel rows, string text, string detail, bool on)
        {
            var box = new CheckBox
            {
                Text = text,
                Checked = on,
                AutoSize = true,
                AccessibleDescription = detail,
                Font = new Font("Segoe UI", 10F, FontStyle.Bold),
                Margin = new Padding(0, 0, 0, 2)
            };
            rows.Controls.Add(box);
            rows.Controls.Add(Line(detail, 9F, FontStyle.Regular, Quiet, 18, 14));
            return box;
        }

        void Save()
        {
            Settings.OpenAtSignIn = signIn.Checked;
            Settings.Location = location.Checked;
            Settings.SetUp = true;
        }
    }

    sealed class MainWindow : Form
    {
        readonly WebView2 view = new WebView2();
        readonly RegisteredWaitHandle showAgain;
        readonly Uri address = Settings.Address;
        readonly bool pin;

        public MainWindow(WaitHandle show, bool pin)
        {
            this.pin = pin;
            Text = "Seramet";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            BackColor = Color.FromArgb(0xf8, 0xfa, 0xfb);
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(1200, 760);
            MinimumSize = new Size(420, 480);
            WindowState = FormWindowState.Maximized;
            view.Dock = DockStyle.Fill;
            Controls.Add(view);
            showAgain = ThreadPool.RegisterWaitForSingleObject(show, delegate
            {
                if (IsHandleCreated && !IsDisposed) BeginInvoke(new Action(BringForward));
            }, null, Timeout.Infinite, false);
            Shown += async delegate { await Open(); };
        }

        void BringForward()
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Maximized;
            Activate();
        }

        async Task Open()
        {
            try
            {
                Directory.CreateDirectory(Settings.Folder);
                var engine = await CoreWebView2Environment.CreateAsync(null, Settings.Folder);
                await view.EnsureCoreWebView2Async(engine);
                var page = view.CoreWebView2;
                page.PermissionRequested += Permission;
                page.NewWindowRequested += NewWindow;
                page.ProcessFailed += delegate(object sender, CoreWebView2ProcessFailedEventArgs failed)
                {
                    Settings.Log("Page stopped: " + failed.ProcessFailedKind);
                    if (failed.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) page.Reload();
                };
                if (pin)
                {
                    // After the first page, and outside this event: a dialog opened inside one of the
                    // engine's events stops the page from loading until it is closed.
                    EventHandler<CoreWebView2NavigationCompletedEventArgs> loaded = null;
                    loaded = delegate
                    {
                        page.NavigationCompleted -= loaded;
                        BeginInvoke(new Action(async delegate { await PinToTaskbar(); }));
                    };
                    page.NavigationCompleted += loaded;
                }
                page.Navigate(address.AbsoluteUri);
                Settings.Log("Opened with WebView2 " + engine.BrowserVersionString);
            }
            catch (Exception error)
            {
                Settings.Log("Could not open: " + error.GetType().Name + " " + error.Message);
                MessageBox.Show(this,
                    "Seramet can't open in its own window because Microsoft Edge WebView2 is missing or isn't working on this PC. " +
                    "It will open in your browser instead.\n\nTo fix it, connect to the internet and run the Seramet installer again.",
                    "Seramet", MessageBoxButtons.OK, MessageBoxIcon.Information);
                InBrowser(address.AbsoluteUri);
                Close();
            }
        }

        bool IsSeramet(string uri)
        {
            Uri parsed;
            return Uri.TryCreate(uri, UriKind.Absolute, out parsed) &&
                parsed.GetLeftPart(UriPartial.Authority) == address.GetLeftPart(UriPartial.Authority);
        }

        void Permission(object sender, CoreWebView2PermissionRequestedEventArgs request)
        {
            if (!IsSeramet(request.Uri)) return;
            // The hub and the printer service on this same PC, which this app was installed with.
            if (request.PermissionKind == CoreWebView2PermissionKind.LoopbackNetwork ||
                (request.PermissionKind == CoreWebView2PermissionKind.Geolocation && Settings.Location))
                request.State = CoreWebView2PermissionState.Allow;
            // Anything else keeps the engine's own question to the person.
        }

        void NewWindow(object sender, CoreWebView2NewWindowRequestedEventArgs request)
        {
            Uri target;
            // Seramet's own print windows open here; other sites open in the browser.
            if (!Uri.TryCreate(request.Uri, UriKind.Absolute, out target) || IsSeramet(request.Uri) ||
                (target.Scheme != Uri.UriSchemeHttps && target.Scheme != Uri.UriSchemeHttp)) return;
            request.Handled = true;
            InBrowser(target.AbsoluteUri);
        }

        static void InBrowser(string uri)
        {
            try { Process.Start(new ProcessStartInfo(uri) { UseShellExecute = true }); }
            catch (Exception error) { Settings.Log("No browser: " + error.Message); }
        }

        async Task PinToTaskbar()
        {
            var result = "not offered by this version of Windows";
            try
            {
                result = await TaskbarPin.Request();
            }
            catch (Exception error)
            {
                var cause = error.InnerException ?? error;
                result = "failed: " + cause.GetType().Name + " " + cause.Message;
            }
            Settings.Log("Pin to taskbar: " + result);
            if (result == TaskbarPin.Pinned || result == TaskbarPin.Declined || IsDisposed) return;
            MessageBox.Show(this,
                "To keep Seramet on the taskbar, right-click its icon at the bottom of the screen and choose Pin to taskbar.",
                "Seramet", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) showAgain.Unregister(null);
            base.Dispose(disposing);
        }
    }

    /// <summary>
    /// Windows' own "pin this app?" question (Windows.UI.Shell.TaskbarManager). Only Windows can pin
    /// an app, only while it is in front, and most versions allow it only to publishers Microsoft has
    /// approved (KI-406-WINDOWS-PIN-APPROVAL). Reached by name because the compiler that comes with
    /// Windows has no reference for it.
    /// </summary>
    static class TaskbarPin
    {
        public const string Pinned = "pinned";
        public const string Declined = "declined";

        static Type Find(string name, string assembly)
        {
            return Type.GetType(name + ", " + assembly + ", ContentType=WindowsRuntime", false);
        }

        /// <summary>Whether Windows lets this app ask at all.</summary>
        public static bool Available()
        {
            try
            {
                var type = Find("Windows.UI.Shell.TaskbarManager", "Windows.UI.Shell");
                var taskbar = type == null ? null : type.GetMethod("GetDefault").Invoke(null, null);
                if (taskbar == null || !(bool)type.GetProperty("IsSupported").GetValue(taskbar, null) ||
                    !(bool)type.GetProperty("IsPinningAllowed").GetValue(taskbar, null)) return false;
                type.GetMethod("IsCurrentAppPinnedAsync").Invoke(taskbar, null);
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }

        public static async Task<string> Request()
        {
            var type = Find("Windows.UI.Shell.TaskbarManager", "Windows.UI.Shell");
            if (type == null) return "not offered by this version of Windows";
            var taskbar = type.GetMethod("GetDefault").Invoke(null, null);
            if (taskbar == null || !(bool)type.GetProperty("IsSupported").GetValue(taskbar, null))
                return "not supported on this PC";
            if (!(bool)type.GetProperty("IsPinningAllowed").GetValue(taskbar, null))
                return "not allowed on this PC";
            if (await Answer(type, taskbar, "IsCurrentAppPinnedAsync")) return Pinned;
            var asked = Stopwatch.StartNew();
            if (await Answer(type, taskbar, "RequestPinCurrentAppAsync")) return Pinned;
            // A refusal quicker than anyone can click came from Windows, not from a person.
            return asked.ElapsedMilliseconds < 700 ? "refused by Windows" : Declined;
        }

        static async Task<bool> Answer(Type type, object taskbar, string question)
        {
            var method = type.GetMethod(question);
            var operation = method.Invoke(taskbar, null);
            var status = Find("Windows.Foundation.IAsyncInfo", "Windows.Foundation").GetProperty("Status");
            // AsyncStatus: 0 is still running.
            while (Convert.ToInt32(status.GetValue(operation, null)) == 0) await Task.Delay(100);
            return (bool)method.ReturnType.GetMethod("GetResults").Invoke(operation, null);
        }
    }
}
