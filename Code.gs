// ===== LINE 作業收集 Bot =====
// 平台：Google Apps Script
// 功能：接收 LINE 群組的作業檔案/影片，依「課程/日期」存入 Google Drive，
//       檔名自動改為「學號_姓名_原檔名」，並記錄到試算表

// 學號格式：4100E102 或 A130E113（支援兩種格式）
var STUDENT_ID_PATTERN = /[A-Z]?\d{3,4}[A-Z]\d{3}/g;

// 要收集的訊息類型（要收截圖可加入 'image'）
var COLLECT_TYPES = ['file', 'video'];

// 學生貼的 Google 雲端硬碟連結也當成作業收
var DRIVE_LINK_PATTERN = /https?:\/\/(?:drive|docs)\.google\.com\/\S+/g;

// 老師自己的 LINE userId：上傳的課堂補充內容照收，但不提醒填學號
var TEACHER_IDS = ['U960b75f74aa10030ead290ffb806624e'];

var NO_ID        = '未填學號';
var LINK_ONLY    = '（連結未複製）';
var ROSTER_SHEET = '學生名單';
var ERROR_SHEET  = '錯誤記錄';

// LINE Verify 用（GET 請求回傳 200）
function doGet(e) {
  return ContentService.createTextOutput('OK').setMimeType(ContentService.MimeType.TEXT);
}

// LINE Webhook 進入點
function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents);
    var events = body.events;

    for (var i = 0; i < events.length; i++) {
      try {
        handleEvent(events[i]);
      } catch (err) {
        logError('handleEvent', err);
        forgetEvent(events[i]);
      }
    }
  } catch (err) {
    logError('doPost', err);
  }

  return ContentService.createTextOutput(JSON.stringify({ status: 'ok' }))
    .setMimeType(ContentService.MimeType.JSON);
}

// 處理每一個事件
function handleEvent(event) {
  // 只處理群組
  if (!event.source || event.source.type !== 'group') return;

  // LINE 會把 GAS 回的 302 當成失敗而重送同一事件，用事件 ID 擋掉重複
  if (isDuplicateEvent(event.webhookEventId)) return;

  var groupId   = event.source.groupId;
  var courseName = getCourseName(groupId);

  // Bot 被加入群組：自我介紹
  if (event.type === 'join') {
    reply(event.replyToken, '📚 作業收集 Bot 已加入「' + courseName + '」\n'
      + '1. 先傳一則訊息：學號 姓名（例：4130E110 伊勞克）\n'
      + '2. 之後直接上傳作業檔案，或貼上 Google 雲端硬碟連結\n\n'
      + '1. Send one message: StudentID Name (e.g. 4130E110 Mark)\n'
      + '2. Then upload your homework file here, or paste a Google Drive link');
    return;
  }

  if (event.type !== 'message') return;

  var userId  = event.source.userId;
  var msgType = event.message.type;

  if (msgType === 'text') {
    var links    = event.message.text.match(DRIVE_LINK_PATTERN) || [];
    var text     = event.message.text.replace(DRIVE_LINK_PATTERN, ' ');  // 連結裡的亂碼可能被誤認成學號，先拿掉
    var messages = [];

    // 文字訊息含學號 → 登記學號/姓名，並補正先前未填學號的檔案
    var ids = text.toUpperCase().match(STUDENT_ID_PATTERN);
    if (ids) {
      var name = sanitize(text.replace(new RegExp(STUDENT_ID_PATTERN.source, 'gi'), ' ')
        .replace(/[\s,，.。:：_\-]+/g, ' ').trim());
      if (name.length > 20) name = '';

      var displayName = getDisplayName(userId, groupId);
      var student     = saveStudent(userId, displayName, ids, name);
      var fixed       = renamePendingFiles(userId, student);

      var msg = '✅ 已登記 Registered：' + student.ids.join(', ') + ' ' + (student.name || displayName);
      if (fixed > 0) msg += '\n已補正先前 ' + fixed + ' 個檔案的檔名 (' + fixed + ' earlier file(s) renamed)';
      messages.push(msg);
    }

    // 文字訊息含 Google 雲端硬碟連結 → 當成作業收下
    for (var k = 0; k < links.length; k++) {
      messages.push(saveDriveLink(event, courseName, groupId, links[k]));
    }

    if (messages.length > 0) reply(event.replyToken, messages.join('\n\n'));

  } else if (COLLECT_TYPES.indexOf(msgType) !== -1) {
    saveSubmission(event, courseName, groupId);
  }
}

// 同一個事件 ID 在 6 小時內處理過就視為重複
function isDuplicateEvent(eventId) {
  if (!eventId) return false;
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var cache = CacheService.getScriptCache();
    if (cache.get('evt_' + eventId)) return true;
    cache.put('evt_' + eventId, '1', 21600);
    return false;
  } finally {
    lock.releaseLock();
  }
}

// 處理失敗時取消「已處理」記號，讓 LINE 重送的同一事件可以再試一次（寧可重複也不要漏收）
function forgetEvent(event) {
  if (event && event.webhookEventId) {
    CacheService.getScriptCache().remove('evt_' + event.webhookEventId);
  }
}

// 下載檔案並存入 Google Drive
function saveSubmission(event, courseName, groupId) {
  var userId = event.source.userId;
  try {
    var now         = new Date();
    var displayName = getDisplayName(userId, groupId);
    var student     = getStudent(userId);
    var original    = event.message.fileName
      || (event.message.type + '_' + Utilities.formatDate(now, 'Asia/Taipei', 'HHmmss')
          + { video: '.mp4', image: '.jpg', audio: '.m4a' }[event.message.type]);

    // 學號：檔名裡有就用檔名的，否則用登記的
    var idsInName = original.toUpperCase().match(STUDENT_ID_PATTERN);
    var ids       = idsInName || (student ? student.ids : []);
    var name      = (student && student.name) || displayName;

    // 從 LINE 下載內容
    var response = UrlFetchApp.fetch(
      'https://api-data.line.me/v2/bot/message/' + event.message.id + '/content',
      { headers: { 'Authorization': 'Bearer ' + CONFIG.LINE_CHANNEL_ACCESS_TOKEN } });
    var blob = response.getBlob();

    // 檔名：學號_姓名_原檔名
    var dayFolder = getDayFolder(courseName, now);
    var fileName  = uniqueName(dayFolder, buildFileName(ids, name, original), now);

    blob.setName(fileName);
    var file = dayFolder.createFile(blob);

    logToSheet(courseName, [
      Utilities.formatDate(now, 'Asia/Taipei', 'yyyy-MM-dd HH:mm:ss'),
      displayName,
      ids.length > 0 ? asText(ids.join(', ')) : NO_ID,
      name,
      fileName,
      original,
      file.getUrl(),
      userId,
      file.getId()
    ]);

    reply(event.replyToken, receivedMessage(ids, displayName, fileName, userId));

  } catch (err) {
    logError('saveSubmission', err);
    forgetEvent(event);
    reply(event.replyToken, '❌ 檔案收取失敗，請再傳一次或通知老師。\nUpload failed, please try again.');
  }
}

// 學生貼 Google 雲端硬碟連結：把檔案複製一份到作業資料夾；複製不了也會把連結記進試算表
function saveDriveLink(event, courseName, groupId, link) {
  var userId      = event.source.userId;
  var now         = new Date();
  var time        = Utilities.formatDate(now, 'Asia/Taipei', 'yyyy-MM-dd HH:mm:ss');
  var displayName = getDisplayName(userId, groupId);
  var student     = getStudent(userId);
  var ids         = student ? student.ids : [];
  var name        = (student && student.name) || displayName;

  try {
    var m = link.match(/\/d\/([\w-]{20,})/) || link.match(/[?&]id=([\w-]{20,})/);
    if (!m) throw new Error('不是單一檔案的連結：' + link);

    var source   = DriveApp.getFileById(m[1]);
    var original = source.getName();
    ids = original.toUpperCase().match(STUDENT_ID_PATTERN) || ids;

    var dayFolder = getDayFolder(courseName, now);
    var fileName  = uniqueName(dayFolder, buildFileName(ids, name, original), now);
    var copy      = source.makeCopy(fileName, dayFolder);

    logToSheet(courseName, [time, displayName, ids.length > 0 ? asText(ids.join(', ')) : NO_ID, name,
      fileName, original, copy.getUrl(), userId, copy.getId()]);
    return receivedMessage(ids, displayName, fileName, userId);

  } catch (err) {
    logError('saveDriveLink', err);
    logToSheet(courseName, [time, displayName, ids.length > 0 ? asText(ids.join(', ')) : NO_ID, name,
      LINK_ONLY, link, link, userId, '']);
    return '⚠️ 連結已記錄，但我無法複製這個檔案。請確認它是「單一檔案」，分享設定改成「知道連結的任何人」，再貼一次。\n'
      + 'Link saved, but I cannot copy the file. Please share ONE file as "Anyone with the link" and send the link again.';
  }
}

// 資料夾結構：根目錄 / 課程名稱 / 日期
function getDayFolder(courseName, now) {
  var rootFolder   = DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID);
  var courseFolder = getOrCreateFolder(rootFolder, courseName);
  return getOrCreateFolder(courseFolder, Utilities.formatDate(now, 'Asia/Taipei', 'yyyyMMdd'));
}

// 資料夾裡已有同名檔案代表重交：新檔加上時間，舊檔保留
function uniqueName(folder, fileName, now) {
  if (!folder.getFilesByName(fileName).hasNext()) return fileName;
  var dot = fileName.lastIndexOf('.');
  if (dot <= 0) dot = fileName.length;
  return fileName.substring(0, dot) + '_' + Utilities.formatDate(now, 'Asia/Taipei', 'HHmmss') + fileName.substring(dot);
}

// 收到作業後的回覆
function receivedMessage(ids, displayName, fileName, userId) {
  if (ids.length > 0 || TEACHER_IDS.indexOf(userId) !== -1) return '✅ 已收到 Received：' + fileName;
  return '⚠️ ' + displayName + ' 的檔案已收到，但還不知道學號。\n'
    + '請傳一則訊息：學號 姓名（例：4130E110 伊勞克），檔名會自動補上。\n'
    + 'File received, but I don\'t know your student ID. '
    + 'Please send one message: StudentID Name (e.g. 4130E110 Mark).';
}

// 組合檔名：學號_姓名_原檔名（原檔名裡重複的學號/姓名會去掉）
function buildFileName(ids, name, original) {
  var dot  = original.lastIndexOf('.');
  var ext  = dot > 0 ? original.substring(dot) : '';
  var base = dot > 0 ? original.substring(0, dot) : original;

  base = base.replace(new RegExp(STUDENT_ID_PATTERN.source, 'gi'), '');
  if (name) base = base.split(name).join('');
  base = sanitize(base).replace(/^[\s._\-]+|[\s._\-]+$/g, '');

  var parts = [ids.length > 0 ? ids.join('_') : NO_ID, sanitize(name)];
  if (base) parts.push(base);
  return parts.join('_') + ext;
}

// 去掉檔名/資料夾/工作表名稱不能用的字元
function sanitize(s) {
  return String(s).replace(/[\\\/:*?"<>|\[\]]/g, '').trim();
}

// 開頭加單引號讓試算表當成文字，否則 4130E110 會被當成科學記號數字
function asText(s) {
  return "'" + s;
}

// 寫入課程工作表
function logToSheet(courseName, row) {
  var sheet = getOrCreateSheet(courseName,
    ['繳交時間', 'LINE 名稱', '學號', '姓名', '檔名', '原檔名', 'Drive 連結', 'userId', 'fileId']);
  sheet.appendRow(row);
}

// 取得或建立工作表
function getOrCreateSheet(name, header) {
  var ss    = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.appendRow(header);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

// 取得或建立資料夾
function getOrCreateFolder(parent, name) {
  var folders = parent.getFoldersByName(name);
  if (folders.hasNext()) return folders.next();
  return parent.createFolder(name);
}

// 課程名稱：COURSE_MAP 有設定就用設定值，否則自動用 LINE 群組名稱
function getCourseName(groupId) {
  if (CONFIG.COURSE_MAP[groupId]) return CONFIG.COURSE_MAP[groupId];

  var props  = PropertiesService.getScriptProperties();
  var cached = props.getProperty('course_' + groupId);
  if (cached) return cached;

  var name = groupId;
  try {
    var response = UrlFetchApp.fetch('https://api.line.me/v2/bot/group/' + groupId + '/summary', {
      headers: { 'Authorization': 'Bearer ' + CONFIG.LINE_CHANNEL_ACCESS_TOKEN }
    });
    name = sanitize(JSON.parse(response.getContentText()).groupName).substring(0, 90) || groupId;
    props.setProperty('course_' + groupId, name);
  } catch (err) {
    logError('getCourseName', err);
  }
  return name;
}

// 取得 LINE 使用者顯示名稱
function getDisplayName(userId, groupId) {
  try {
    var url      = 'https://api.line.me/v2/bot/group/' + groupId + '/member/' + userId;
    var response = UrlFetchApp.fetch(url, {
      headers: { 'Authorization': 'Bearer ' + CONFIG.LINE_CHANNEL_ACCESS_TOKEN }
    });
    var profile = JSON.parse(response.getContentText());
    return profile.displayName || userId;
  } catch (err) {
    return userId;
  }
}

// ===== 學生名單（試算表「學生名單」工作表，老師也可以直接手動改）=====
// 學生傳「學號 姓名」，Bot 記住 userId 對應，之後上傳的檔案自動對應

function getStudent(userId) {
  var sheet = getOrCreateSheet(ROSTER_SHEET, ['userId', 'LINE 名稱', '學號', '姓名', '更新時間']);
  var data  = sheet.getDataRange().getValues();
  for (var i = 1; i < data.length; i++) {
    if (data[i][0] === userId) {
      return {
        row:  i + 1,
        ids:  String(data[i][2]).split(',').map(function (s) { return s.trim(); }).filter(String),
        name: String(data[i][3])
      };
    }
  }
  return null;
}

function saveStudent(userId, displayName, ids, name) {
  var sheet    = getOrCreateSheet(ROSTER_SHEET, ['userId', 'LINE 名稱', '學號', '姓名', '更新時間']);
  var existing = getStudent(userId);
  if (!name && existing) name = existing.name;

  var row = [userId, displayName, asText(ids.join(', ')), name,
    Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd HH:mm:ss')];
  if (existing) {
    sheet.getRange(existing.row, 1, 1, row.length).setValues([row]);
  } else {
    sheet.appendRow(row);
  }
  return { ids: ids, name: name };
}

// 學生補登學號後，把先前「未填學號」的檔案改名並更新紀錄
function renamePendingFiles(userId, student) {
  var ss     = SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID);
  var sheets = ss.getSheets();
  var count  = 0;

  for (var s = 0; s < sheets.length; s++) {
    var sheetName = sheets[s].getName();
    if (sheetName === ROSTER_SHEET || sheetName === ERROR_SHEET) continue;

    var data = sheets[s].getDataRange().getValues();
    for (var i = 1; i < data.length; i++) {
      if (data[i][7] !== userId || data[i][2] !== NO_ID) continue;

      var name    = student.name || data[i][1];
      var newName = data[i][4];
      if (data[i][8]) {   // 只記了連結、沒有檔案的紀錄不用改檔名
        newName = buildFileName(student.ids, name, String(data[i][5]));
        DriveApp.getFileById(data[i][8]).setName(newName);
      }
      sheets[s].getRange(i + 1, 3, 1, 3).setValues([[asText(student.ids.join(', ')), name, newName]]);
      count++;
    }
  }
  return count;
}

// 回覆訊息（reply 不佔每月推播額度）
function reply(replyToken, text) {
  if (!replyToken) return;
  UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'post',
    contentType: 'application/json',
    headers: { 'Authorization': 'Bearer ' + CONFIG.LINE_CHANNEL_ACCESS_TOKEN },
    payload: JSON.stringify({ replyToken: replyToken, messages: [{ type: 'text', text: text }] }),
    muteHttpExceptions: true
  });
}

// 錯誤寫入試算表「錯誤記錄」工作表，方便事後查
function logError(where, err) {
  Logger.log(where + ' 錯誤：' + err.message);
  try {
    getOrCreateSheet(ERROR_SHEET, ['時間', '位置', '錯誤訊息']).appendRow([
      Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd HH:mm:ss'), where, err.message
    ]);
  } catch (e) {
    Logger.log('logError 失敗：' + e.message);
  }
}

// 自我檢查：在編輯器手動執行，確認 Token / Drive / 試算表都能存取
function selfTest() {
  var bot = UrlFetchApp.fetch('https://api.line.me/v2/bot/info', {
    headers: { 'Authorization': 'Bearer ' + CONFIG.LINE_CHANNEL_ACCESS_TOKEN },
    muteHttpExceptions: true
  });
  Logger.log('LINE Bot：' + bot.getResponseCode() + ' ' + bot.getContentText());
  Logger.log('Drive 資料夾：' + DriveApp.getFolderById(CONFIG.ROOT_FOLDER_ID).getName());
  Logger.log('試算表：' + SpreadsheetApp.openById(CONFIG.SPREADSHEET_ID).getName());
  Logger.log('檔名測試：' + buildFileName(['4130E110'], '伊勞克', '4130E110.伊勞克 .aia'));
}
