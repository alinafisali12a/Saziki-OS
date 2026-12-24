let handler = async (m, { conn, text, usedPrefix, command }) => {
  const tweetText = text || 'Hello World! This is a fake tweet.'
  const username = m.pushName || 'User'
  
  const html = `
<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  body { margin: 0; padding: 20px; background: #15202b; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #ffffff; }
  .tweet { max-width: 600px; margin: 0 auto; background: #192734; border-radius: 16px; padding: 16px; border: 1px solid #38444d; }
  .header { display: flex; align-items: center; margin-bottom: 12px; }
  .avatar { width: 48px; height: 48px; border-radius: 50%; background: #8899a6; margin-right: 12px; }
  .user-info { display: flex; flex-direction: column; }
  .name { font-weight: bold; font-size: 15px; }
  .username { color: #8899a6; font-size: 15px; }
  .content { font-size: 20px; line-height: 1.4; margin-bottom: 16px; }
  .footer { color: #8899a6; font-size: 13px; display: flex; gap: 20px; }
</style>
</head>
<body>
  <div class="tweet">
    <div class="header">
      <div class="avatar"></div>
      <div class="user-info">
        <span class="name">${username}</span>
        <span class="username">@${username.toLowerCase().replace(/\s/g, '')}</span>
      </div>
    </div>
    <div class="content">${tweetText}</div>
    <div class="footer">
      <span>💬 1.2K</span>
      <span>🔁 4.5K</span>
      <span>❤️ 20K</span>
    </div>
  </div>
</body>
</html>
  `

  await conn.aiRich()
    .setTitle('🐦 Fake Tweet')
    .addHtml([html, 'Fake Tweet'])
    .send(m.chat, { quoted: m })
}

handler.help = ['faketweet <text>']
handler.tags = ['fun']
handler.command = ['faketweet', 'tweet']
export default handler