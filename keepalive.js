// Giữ máy chủ miễn phí của Render luôn thức: tự gọi chính mình 10 phút một lần
const url = process.env.RENDER_EXTERNAL_URL;
if (url) setInterval(() => fetch(url + '/health').catch(() => {}), 10 * 60 * 1000).unref();
