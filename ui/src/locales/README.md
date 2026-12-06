# Ngôn ngữ giao diện

Chọn **View → Language → Tiếng Việt**. Để trở lại tiếng Anh, chọn **Hiển thị → Ngôn ngữ → English**. Giao diện đổi ngay và lưu lựa chọn trên trình duyệt hoặc WebView của ứng dụng.

Gọi **tr()** ở nơi hiển thị văn bản. Dùng chuỗi tiếng Anh làm khóa và thêm bản dịch vào **vi.json**. Chuỗi chưa có bản dịch hiển thị bằng tiếng Anh. Giữ nguyên ID lệnh, đường dẫn menu dùng nội bộ, model linh kiện, tên tín hiệu, lệnh SPICE và đơn vị.

| Tiếng Anh | Tiếng Việt |
| --- | --- |
| Schematic | Sơ đồ mạch |
| Net | Nút mạch |
| Net label | Nhãn nút mạch |
| Pin | Chân |
| Probe | Đầu đo |
| Oscilloscope / Scope | Dao động ký |
| Operating point | Điểm làm việc DC |
| Transient analysis | Phân tích quá độ |
| AC sweep | Quét tần số AC |
| Parameter sweep | Quét tham số |
| Loop gain | Độ lợi vòng lặp |

Tham khảo [Microsoft Vietnamese Localization Style Guide](https://learn.microsoft.com/vi-vn/globalization/reference/microsoft-style-guides) để thống nhất cách viết. Khi sửa thuật ngữ, xem chuỗi trong màn hình sử dụng nó. Ví dụ, *scope* trong dao động ký khác *scope* trong phạm vi phím tắt.

**vi.json** dùng cặp khóa–giá trị phẳng theo [định dạng JSON của Weblate](https://docs.weblate.org/en/latest/formats/json.html). Khi cần tạo tệp nguồn cho Weblate hoặc Lingo.dev, tạo một tệp JSON với cùng các khóa và đặt giá trị tiếng Anh bằng chính khóa. Có thể dùng [Translate Toolkit](https://github.com/translate/translate) để chuyển hai tệp sang PO bằng **json2po** và kiểm tra biến, ký tự thoát và thẻ bằng **pofilter**.
