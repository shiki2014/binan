/**
 * 邮件告警通道
 *
 * SMTP 配置放在 .env（不进数据库，避免明文落在库里）：
 *   SMTP_HOST=smtp.qq.com
 *   SMTP_PORT=465
 *   SMTP_SECURE=1           # 465 用 1（SSL），587 用 0（STARTTLS）
 *   SMTP_USER=xxx@qq.com
 *   SMTP_PASS=授权码
 *   SMTP_FROM=xxx@qq.com    # 可选，默认同 SMTP_USER
 *
 * 是否发送、发给谁由系统设置控制：alert_email_enabled / alert_email_to
 */
const nodemailer = require('nodemailer')

let transporter = null
let transporterFingerprint = ''

function getSmtpConfig() {
  const host = String(process.env.SMTP_HOST || '').trim()
  const port = Number(process.env.SMTP_PORT || 465)
  const secure = String(process.env.SMTP_SECURE || '1') === '1'
  const user = String(process.env.SMTP_USER || '').trim()
  const pass = String(process.env.SMTP_PASS || '')
  const from = String(process.env.SMTP_FROM || user).trim()
  return { host, port, secure, user, pass, from }
}

function isSmtpConfigured() {
  const config = getSmtpConfig()
  return Boolean(config.host && config.user && config.pass)
}

function getTransporter() {
  const config = getSmtpConfig()
  const fingerprint = `${config.host}:${config.port}:${config.secure}:${config.user}`
  if (transporter && transporterFingerprint === fingerprint) {
    return transporter
  }
  transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 15000
  })
  transporterFingerprint = fingerprint
  return transporter
}

async function sendAlertEmail({ subject, text, to, settings }) {
  const enabled = settings ? Boolean(settings.alert_email_enabled) : true
  const recipients = String((settings && settings.alert_email_to) || to || '').trim()
  if (!enabled || !recipients) {
    return { sent: false, reason: 'disabled_or_empty_to' }
  }
  if (!isSmtpConfigured()) {
    return { sent: false, reason: 'smtp_not_configured' }
  }
  const config = getSmtpConfig()
  const info = await getTransporter().sendMail({
    from: config.from,
    to: recipients,
    subject,
    text
  })
  return { sent: true, messageId: info && info.messageId }
}

module.exports = {
  isSmtpConfigured,
  getSmtpConfig,
  sendAlertEmail
}
