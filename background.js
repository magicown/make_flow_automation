// 아이콘 클릭 시 사이드패널 열기
chrome.action.onClicked.addListener(async (tab) => {
  await chrome.sidePanel.open({ tabId: tab.id });
});

// content.js로부터 다운로드 요청 받기
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'download') {
    chrome.downloads.download({
      url: msg.url,
      filename: msg.filename,
      conflictAction: 'uniquify',  // 같은 이름 있으면 (1), (2) 붙임
      saveAs: false
    }, (downloadId) => {
      if (chrome.runtime.lastError) {
        console.error('[FlowHelper] download error:', chrome.runtime.lastError);
        sendResponse({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        sendResponse({ ok: true, downloadId });
      }
    });
    return true;  // async response
  }
});
