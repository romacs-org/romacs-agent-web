let noticeTimer = 0;
export function notice(text, duration = 6000) {
  document.getElementById("notice").textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { document.getElementById("notice").textContent = ""; }, duration);
}
