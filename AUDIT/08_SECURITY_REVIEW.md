# Security review

Observed controls: browser CSP/HSTS/CORS and fixed Telegram relay targets; bounded profile/import validation; backup tests exclude Telegram credentials; Tauri asset protocol has a limited scope; selected secrets use sealed storage.

Open review items:
1. Custom Telegram API hash is stored in serialized settings; check file ACLs and consider sealed storage.
2. Tauri CSP permits unsafe-eval; verify actual dependency before tightening.
3. Main webview has privileged IPC; review QuickCSS/theme/plugin content and XSS boundaries.
4. Android FCM service is scaffolding, not OTP delivery.
5. No penetration, dependency, ACL or live Worker header audit performed.

No exploit was confirmed.
