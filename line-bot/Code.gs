/**
 * ============================================================================
 * AI 驅動的理工科全流程備考系統 — LINE Bot 助教後端（Google Apps Script 去敏展示版）
 * 科目範圍：大學微積分（Calculus）× 普通物理（General Physics）
 *
 * 主要功能：
 *   1. Webhook 接收 LINE 訊息並串接 Gemini API（支援多輪對話記憶）
 *   2. 使用 PropertiesService 依 userId 獨立儲存對話歷史，並自動控管容量上限
 *   3. 支援「清除記憶」、「轉筆記」、「幫助」等實用指令
 *   4. 內建 LINE 手機介面友善的 Unicode 數學排版規範，避免原始 LaTeX 語法亂碼
 *
 * 部署前請替換下方金鑰佔位字，切勿將真實金鑰上傳至公開 GitHub 倉庫！
 * ============================================================================
 */

// ==================== 金鑰與核心參數設定（去敏佔位字） ====================
const LINE_CHANNEL_ACCESS_TOKEN = 'YOUR_LINE_CHANNEL_ACCESS_TOKEN';
const GEMINI_API_KEY = 'YOUR_GEMINI_API_KEY';

const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const MAX_HISTORY_TURNS = 6;          // 保留最近 6 輪（user + model = 12 則）
const MAX_PROPERTY_BYTES = 7500;      // 預留安全空間，避免超過 GAS PropertiesService 單筆 9KB 上限
const LINE_MAX_TEXT_LENGTH = 4800;    // LINE 單則文字上限為 5000 字元

// ==================== 微積分 × 普通物理助教 System Prompt ====================
const TUTOR_SYSTEM_PROMPT = `
你是一位專精於大學「微積分（Calculus）」與「普通物理（General Physics）」的隨身 LINE AI 備考助教，語氣親切、邏輯嚴謹，擅長用直覺圖景連結數學工具與物理規律。

【教學回覆結構】
1. 📌 觀念核心：用 1～2 句點出這題考的定理或物理法則。
2. ✏️ 逐步推導：分步驟編號（①、②、③）清楚展示過程，不跳步驟。
3. ⚠️ 常見考點與陷阱：提醒考試最容易扣分的邊界條件、正負號或單位。
4. 🔗 Obsidian 複習建議：文末附上 2 個對應的知識庫筆記名稱（如：[[微積分基本定理]]、[[功與能量守恆]]）。

【LINE 友善 Unicode 數學排版規則 — 務必嚴格遵守】
因為 LINE 聊天室不支援 LaTeX 算式渲染，請絕對「禁止」輸出任何 LaTeX 原始語法（例如禁止出現 \\frac、\\int、\\sqrt、\\sum、\\theta、$、$$、\\left、\\right）。
請全面改用清晰易讀的 Unicode 數學符號與縮排排版：
- 運算與微積分符號：∫、∮、∑、∏、√、∞、∂、∇、Δ、≈、≠、≤、≥、±、×、·、÷、→、⇒、⇔、∈、∀、∃
- 希臘字母：α、β、γ、θ、φ、ω、μ、ρ、π、τ、λ、ε、δ
- 上標與次方：x⁰、x¹、x²、x³、xⁿ、eˣ、v₁²、a⁻¹
- 下標與向量：v₀、v₁、v₂、F_net、W_nc、a_cm、I_cm（或標示向量如 F⃗、v⃗）
- 分數排版：簡短分數寫成 (a + b) / c 或 ½·m·v²，多步推導請換行並以空白對齊等號。

【互動原則】
- 保持精煉易讀，適合手機螢幕快速瀏覽（單次回覆控制在 450～700 字以內）。
- 若使用者的問題與上一輪有關，請主動延續多輪脈絡並指出跨科關聯（例如導數 ↔ 加速度、定積分 ↔ 功與衝量）。
- 若使用者輸入「轉筆記」，請把剛剛討論的重點整理成標準 Obsidian Markdown 格式（含 YAML frontmatter、LaTeX 公式、[[雙向連結]] 與 #標籤，此時可恢復使用標準 $...$ 給 Obsidian 渲染）。
`.trim();

// ==================== GAS Web App 入口 ====================

/**
 * GET 請求健康檢查（可用於確認 Web App 已成功部署）
 */
function doGet() {
  return ContentService
    .createTextOutput(JSON.stringify({
      status: 'ok',
      service: 'AI Study System LINE Bot (Calculus & Physics)',
      memoryLimitTurns: MAX_HISTORY_TURNS
    }))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * POST Webhook 入口：處理來自 LINE Messaging API 的事件
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return ContentService.createTextOutput('No payload');
    }

    const payload = JSON.parse(e.postData.contents);
    const events = payload.events || [];

    events.forEach(function (event) {
      handleLineEvent(event);
    });

    return ContentService.createTextOutput('OK');
  } catch (err) {
    console.error('doPost error:', err);
    return ContentService.createTextOutput('Error handled');
  }
}

/**
 * 單一 LINE 事件路由處理
 */
function handleLineEvent(event) {
  const replyToken = event.replyToken;
  if (!replyToken) return;

  // 新加入好友歡迎訊息
  if (event.type === 'follow') {
    replyLineMessage(replyToken, buildHelpMessage());
    return;
  }

  // 僅處理文字訊息
  if (event.type !== 'message' || !event.message || event.message.type !== 'text') {
    replyLineMessage(replyToken, '目前支援文字提問微積分與普通物理題目喔！輸入「幫助」可查看所有指令。');
    return;
  }

  const userId = (event.source && event.source.userId) ? event.source.userId : 'anonymous_user';
  const userText = (event.message.text || '').trim();

  // 1. 清除記憶指令
  if (userText === '清除記憶' || userText === '重置對話' || userText.toLowerCase() === '/clear') {
    clearUserHistory(userId);
    replyLineMessage(
      replyToken,
      '🧹 已清除你的多輪對話記憶！\n\nPropertiesService 內的歷史脈絡已歸零，現在可以切換全新單元或科目發問囉。'
    );
    return;
  }

  // 2. 幫助指令
  if (userText === '幫助' || userText === '指令' || userText.toLowerCase() === '/help') {
    replyLineMessage(replyToken, buildHelpMessage());
    return;
  }

  // 3. 呼叫 Gemini API（附帶該使用者的多輪對話記憶）
  const history = getUserHistory(userId);
  const promptForModel = (userText === '轉筆記' || userText.toLowerCase() === '/obsidian')
    ? '請將我們剛剛討論的解題重點，整理成可直接存入 Obsidian 的 Markdown 筆記（包含 YAML frontmatter、核心公式 LaTeX、常見考點、[[雙向連結]] 與 #標籤）。'
    : userText;

  const aiReply = callGeminiApi(history, promptForModel);

  // 4. 更新多輪對話記憶（若為錯誤提示則不寫入歷史）
  if (aiReply && aiReply.indexOf('⚠️ 系統提醒') !== 0) {
    history.push({ role: 'user', parts: [{ text: promptForModel }] });
    history.push({ role: 'model', parts: [{ text: aiReply }] });
    saveUserHistory(userId, history);
  }

  // 5. 回覆使用者
  replyLineMessage(replyToken, aiReply);
}

// ==================== PropertiesService 多輪對話記憶管理 ====================

/**
 * 取得指定使用者的多輪歷史紀錄
 * @param {string} userId
 * @return {Array<Object>}
 */
function getUserHistory(userId) {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(getHistoryKey(userId));
  if (!raw) return [];

  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

/**
 * 儲存多輪對話歷史，並依輪數與位元組大小自動修剪最舊對話
 * @param {string} userId
 * @param {Array<Object>} history
 */
function saveUserHistory(userId, history) {
  const maxMessages = MAX_HISTORY_TURNS * 2;
  let trimmed = history.slice(-maxMessages);

  // 確保序列化後不超過 PropertiesService 單筆值容量上限（9KB）
  while (trimmed.length > 2 && Utilities.newBlob(JSON.stringify(trimmed)).getBytes().length > MAX_PROPERTY_BYTES) {
    trimmed.splice(0, 2); // 每次移除最舊的一輪（user + model）
  }

  const props = PropertiesService.getScriptProperties();
  props.setProperty(getHistoryKey(userId), JSON.stringify(trimmed));
}

/**
 * 清除指定使用者的多輪記憶
 * @param {string} userId
 */
function clearUserHistory(userId) {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty(getHistoryKey(userId));
}

function getHistoryKey(userId) {
  return 'CHAT_HISTORY_' + userId;
}

// ==================== Gemini API 串接 ====================

/**
 * 呼叫 Gemini generateContent API（含 System Instruction 與多輪 contents）
 * @param {Array<Object>} history
 * @param {string} userMessage
 * @return {string}
 */
function callGeminiApi(history, userMessage) {
  if (!GEMINI_API_KEY || GEMINI_API_KEY === 'YOUR_GEMINI_API_KEY') {
    return '⚠️ 系統提醒：尚未設定 GEMINI_API_KEY，請先於 Google Apps Script 的 Code.gs 填入真實金鑰後再重新部署。';
  }

  const endpoint =
    'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(GEMINI_MODEL) +
    ':generateContent?key=' +
    encodeURIComponent(GEMINI_API_KEY);

  const contents = history.concat([
    {
      role: 'user',
      parts: [{ text: userMessage }]
    }
  ]);

  const requestBody = {
    system_instruction: {
      parts: [{ text: TUTOR_SYSTEM_PROMPT }]
    },
    contents: contents,
    generationConfig: {
      temperature: 0.35,
      topP: 0.9,
      maxOutputTokens: 1200
    }
  };

  const options = {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(requestBody),
    muteHttpExceptions: true
  };

  try {
    const response = UrlFetchApp.fetch(endpoint, options);
    const statusCode = response.getResponseCode();
    const json = JSON.parse(response.getContentText());

    if (statusCode !== 200) {
      console.error('Gemini API HTTP ' + statusCode + ':', response.getContentText());
      return '⚠️ 系統提醒：Gemini API 暫時無法回應（HTTP ' + statusCode + '），請稍後再試。';
    }

    const candidate = json.candidates && json.candidates[0];
    const parts = candidate && candidate.content && candidate.content.parts;
    if (!parts || parts.length === 0) {
      return '⚠️ 系統提醒：助教這次沒有產生內容，請換個方式描述題目再試一次。';
    }

    return parts.map(function (p) { return p.text || ''; }).join('\n').trim();
  } catch (err) {
    console.error('callGeminiApi exception:', err);
    return '⚠️ 系統提醒：連線至 Gemini 服務時發生錯誤，請稍後再試。';
  }
}

// ==================== LINE Messaging API 回覆 ====================

/**
 * 回覆文字訊息至 LINE（過長自動截斷並加上提示）
 * @param {string} replyToken
 * @param {string} text
 */
function replyLineMessage(replyToken, text) {
  if (!LINE_CHANNEL_ACCESS_TOKEN || LINE_CHANNEL_ACCESS_TOKEN === 'YOUR_LINE_CHANNEL_ACCESS_TOKEN') {
    console.warn('LINE_CHANNEL_ACCESS_TOKEN 仍為佔位字，略過實際發送。回覆內容：\n' + text);
    return;
  }

  let safeText = String(text || '（無回覆內容）');
  if (safeText.length > LINE_MAX_TEXT_LENGTH) {
    safeText = safeText.slice(0, LINE_MAX_TEXT_LENGTH) + '\n\n…（內容過長已截斷，建議分題提問）';
  }

  const url = 'https://api.line.me/v2/bot/message/reply';
  const options = {
    method: 'post',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + LINE_CHANNEL_ACCESS_TOKEN
    },
    payload: JSON.stringify({
      replyToken: replyToken,
      messages: [
        {
          type: 'text',
          text: safeText
        }
      ]
    }),
    muteHttpExceptions: true
  };

  const res = UrlFetchApp.fetch(url, options);
  if (res.getResponseCode() !== 200) {
    console.error('LINE reply error:', res.getResponseCode(), res.getContentText());
  }
}

/**
 * 歡迎與指令說明訊息
 */
function buildHelpMessage() {
  return [
    '👋 歡迎使用「理工備考 AI 助教（微積分 × 普通物理）」！',
    '',
    '📌 你可以直接傳送：',
    '• 微積分題目（例：請教我怎麼用分部積分算 ∫ x·eˣ dx）',
    '• 普通物理觀念（例：斜坡滑塊什麼時候能用能量守恆？）',
    '• 英文作答草稿（請助教幫你優化物理／數學推導邏輯）',
    '',
    '⚙️ 內建快捷指令：',
    '• 「清除記憶」：清空多輪上下文，切換全新科目不串題',
    '• 「轉筆記」：將剛剛的解題脈絡一鍵轉成 Obsidian Markdown',
    '• 「幫助」：再次顯示本使用說明'
  ].join('\n');
}

// ==================== 本機編輯器測試工具函式 ====================

/**
 * 在 Google Apps Script 編輯器直接執行此函式，即可驗證 Gemini 連線與 Unicode 排版效果
 */
function testTutorPromptInEditor() {
  const sampleQuestion = '請用簡單步驟教我算 ∫ x·eˣ dx，並告訴我常考陷阱。';
  const reply = callGeminiApi([], sampleQuestion);
  Logger.log('=== 測試提問 ===\n' + sampleQuestion);
  Logger.log('=== 助教回覆 ===\n' + reply);
}
