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

  // 이미 저장된 파일인지 확인 (없는 것만 생성용)
  //   - 폴더 경로까지 포함해 매칭(다른 프로젝트 동명 파일 오탐 방지)
  if (msg.type === 'checkExists') {
    const target = `${msg.folder}/${msg.memo}`.toLowerCase();   // 확장자 앞까지
    chrome.downloads.search({ state: 'complete', limit: 3000, orderBy: ['-startTime'] }, (items) => {
      const found = (items || []).some(it => {
        if (it.exists === false) return false;
        const fn = (it.filename || '').replace(/\\/g, '/').toLowerCase();
        // {폴더}/{파일명}.(png|jpg|...) 형태로 끝나는지
        return new RegExp('(^|/)' + target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(_\\d+)?\\.[a-z0-9]+$').test(fn);
      });
      sendResponse({ ok: true, exists: found });
    });
    return true;
  }
});
