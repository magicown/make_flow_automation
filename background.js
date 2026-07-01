// 아이콘 클릭 시 사이드패널 열기
chrome.action.onClicked.addListener(async (tab) => {
  await chrome.sidePanel.open({ tabId: tab.id });
});

// ====== 다운로드 파일명/확장자 강제 (jfif→jpg 등 정규화) ======
//   download 요청 시 pendingDownload를 설정하면, 그 다운로드의 저장 이름을
//   {폴더}/{이름}.{실제확장자}로 강제한다. (Chrome이 JPEG를 .jfif로 바꾸는 것 방지)
let pendingDownload = null;  // { base, at }
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (pendingDownload && (Date.now() - pendingDownload.at < 30000)) {
    // 실제 콘텐츠(mime) 기준으로 확장자 결정
    let ext;
    if (/jpe?g/i.test(item.mime || '')) ext = 'jpg';
    else if (/png/i.test(item.mime || '')) ext = 'png';
    else if (/webp/i.test(item.mime || '')) ext = 'webp';
    else {
      const m = (item.filename || '').match(/\.([a-z0-9]+)$/i);
      ext = m ? m[1].toLowerCase() : 'jpg';
    }
    if (ext === 'jfif' || ext === 'jpeg') ext = 'jpg';   // 정규화
    const base = pendingDownload.base;
    pendingDownload = null;
    suggest({ filename: `${base}.${ext}`, conflictAction: 'uniquify' });
    return true;
  }
  return false;  // 우리 요청이 아니면 크롬 기본 처리
});

// content.js로부터 다운로드 요청 받기
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'download') {
    // 저장되는 순간 파일명/확장자를 강제하기 위해 pendingDownload 설정 (jfif→jpg)
    const base = (msg.filename || 'image').replace(/\.[a-z0-9]+$/i, '');  // 확장자 떼고 base만
    pendingDownload = { base, at: Date.now() };
    chrome.downloads.download({
      url: msg.url,
      filename: msg.filename,         // 폴백(onDeterminingFilename이 최종 결정)
      conflictAction: 'uniquify',     // 같은 이름 있으면 (1), (2)
      saveAs: false
    }, (downloadId) => {
      if (chrome.runtime.lastError) {
        pendingDownload = null;
        console.error('[FlowHelper] download error:', chrome.runtime.lastError);
        sendResponse({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        sendResponse({ ok: true, downloadId });
      }
    });
    return true;  // async response
  }

  // content.js → "다음 다운로드를 이 이름으로" 예약
  if (msg.type === 'setExpectedDownload') {
    pendingDownload = { base: msg.base, at: Date.now() };
    sendResponse({ ok: true });
    return true;
  }

  // 이미 저장된 파일인지 확인 (없는 것만 생성용)
  //   - 폴더 경로까지 포함해 매칭(다른 프로젝트 동명 파일 오탐 방지)
  if (msg.type === 'checkExists') {
    const folder = (msg.folder || '').toLowerCase();
    const memo = (msg.memo || '').toLowerCase();
    chrome.downloads.search({ state: 'complete', limit: 5000, orderBy: ['-startTime'] }, (items) => {
      const list = (items || []).filter(it => it.exists !== false);
      const norm = it => (it.filename || '').replace(/\\/g, '/').toLowerCase();
      const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // 1차: {폴더}/{이름}.ext 로 끝나는지, 2차(폴더 무시): /{이름}.ext 로 끝나는지
      const reFolder = new RegExp('(^|/)' + esc(folder + '/' + memo) + '(_\\d+| \\(\\d+\\))?\\.[a-z0-9]+$');
      const reMemo   = new RegExp('/' + esc(memo) + '(_\\d+| \\(\\d+\\))?\\.[a-z0-9]+$');
      let found = list.some(it => reFolder.test(norm(it)));
      const foundLoose = found || list.some(it => reMemo.test(norm(it)));
      sendResponse({
        ok: true,
        exists: foundLoose,               // 폴더 무시 매칭까지 포함(더 관대)
        strict: found,
        total: list.length,
        sample: list.slice(0, 3).map(it => norm(it).split('/').slice(-2).join('/'))
      });
    });
    return true;
  }
});
