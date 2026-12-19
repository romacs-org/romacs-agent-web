let noticeTimer = 0;
export function notice(text, duration = 6000) {
  const node = document.getElementById("notice");
  (document.querySelector(".sheet[open]") || document.body).append(node);
  node.textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { document.getElementById("notice").textContent = ""; }, duration);
}
