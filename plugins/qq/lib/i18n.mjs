// Pure JS bilingual catalog for QQ external messages (no node:fs import required).
const ZH_CN = {
  "qq.truncated": "…（后续内容已省略，请在 Moor 中查看完整回复）",
  "qq.media.image": "图片",
  "qq.media.video": "视频",
  "qq.media.voice": "语音",
  "qq.media.file": "文件",
  "qq.media.savedTo": "[{label}] 已保存到：{path}{asr}",
  "qq.media.unsaved": "[{label}{name}]{reason}{asr}",
  "qq.media.asr": "（语音转写：{text}）",
  "qq.media.reason": "（{reason}）",
  "qq.media.noAsr": "未获得平台语音转写；当前插件不提供 ASR，音频路径不代表已理解内容，请用户补充文字或使用可用的转写工具。",
  "qq.media.videoUnparsed": "视频尚未解析；文件路径不代表已理解画面或声音。",
  "qq.webhook.testMessage": "这是一条来自 Moor QQ 插件 Webhook 转发的测试消息",
  "qq.config.missingCredentials": "请填写 QQ 机器人 AppID 和 AppSecret",
  "qq.config.locked": "另一个 Moor 实例正在运行同一 QQ 机器人（单实例锁已占用），已拒绝重复连接"
};
const EN = {
  "qq.truncated": "… (remaining content omitted; view the full reply in Moor)",
  "qq.media.image": "Image",
  "qq.media.video": "Video",
  "qq.media.voice": "Voice",
  "qq.media.file": "File",
  "qq.media.savedTo": "[{label}] Saved to: {path}{asr}",
  "qq.media.unsaved": "[{label}{name}]{reason}{asr}",
  "qq.media.asr": " (transcript: {text})",
  "qq.media.reason": " ({reason})",
  "qq.media.noAsr": "No platform voice transcription available; this plugin does not provide ASR. The audio path does not mean its content was understood—ask the user for text or use an available transcription tool.",
  "qq.media.videoUnparsed": "Video has not been parsed; the file path does not mean visuals or audio were understood.",
  "qq.webhook.testMessage": "This is a test message from the Moor QQ plugin webhook forwarder.",
  "qq.config.missingCredentials": "QQ bot AppID and AppSecret are required",
  "qq.config.locked": "Another Moor instance is already running this QQ bot (single-instance lock held); connection refused"
};

export function loadQqLocaleCatalog(locale) {
  return /^zh/i.test(locale || "") ? ZH_CN : EN;
}

export function createQqTranslator(locale) {
  const primary = loadQqLocaleCatalog(locale);
  const fallback = ZH_CN;
  const tag = /^zh/i.test(locale || "") ? "zh-CN" : "en";
  const t = (key, params = {}) => {
    const tpl = primary[key] ?? fallback[key] ?? key;
    return tpl.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name) => (params[name] !== undefined ? String(params[name]) : whole));
  };
  return { locale: tag, t };
}
