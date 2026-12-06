# Phát hành BetterSPICE Việt hóa qua Winget và nộp phân tích sạch WDSI

## 1. Nộp bộ cài lên Microsoft Security Intelligence (WDSI) để tránh Defender báo nhầm virus
1. Truy cập https://www.microsoft.com/en-us/wdsi/filesubmission
2. Chọn **Software developer** → đăng nhập tài khoản Microsoft.
3. Tải lên tệp `BetterSPICE-Viet-Hoa-1.0.0-Windows-x64-Setup.exe` (SHA-256: `55c8d7dce5a727f845aa22dffc2955c1d7b90db699d197381be81c21c71dce39`).
4. Gửi phân tích để Microsoft cập nhật chữ ký an toàn cho Windows Defender (thường xử lý trong 24–48 giờ).

## 2. Gửi gói lên kho chính thức `microsoft/winget-pkgs`
Thư mục `hdann.BetterSPICEVietHoa/1.0.0-vi.1/` chứa đầy đủ 4 tệp manifest chuẩn Winget 1.6.0 trỏ thẳng về tệp `.exe` trên GitHub Releases.

1. Fork kho https://github.com/microsoft/winget-pkgs về tài khoản GitHub của bạn.
2. Sao chép thư mục `hdann.BetterSPICEVietHoa/1.0.0-vi.1/` vào đúng đường dẫn trong repo fork:
   `manifests/h/hdann/BetterSPICEVietHoa/1.0.0-vi.1/`
3. Mở Pull Request vào `microsoft/winget-pkgs`.
4. Sau khi được duyệt và hợp nhất, người dùng có thể cài không hiện SmartScreen chỉ bằng một lệnh:
   ```powershell
   winget install hdann.BetterSPICEVietHoa
   ```
