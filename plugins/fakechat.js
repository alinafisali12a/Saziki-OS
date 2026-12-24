import { createCanvas, loadImage } from 'canvas'

let handler = async (m, { conn, text }) => {
  if (!text) return m.reply('❌ Usage: .fakechat Message 1 | Message 2 | Message 3')
  
  const messages = text.split('|').map(t => t.trim())
  if (messages.length === 0) return m.reply('❌ Please provide messages separated by |')

  await m.react('💬')

  try {
    const width = 600
    const lineHeight = 60
    const height = 100 + (messages.length * lineHeight)
    
    const canvas = createCanvas(width, height)
    const ctx = canvas.getContext('2d')

    // خلفية واتساب
    ctx.fillStyle = '#0b141a'
    ctx.fillRect(0, 0, width, height)

    // رسم الرسائل
    ctx.font = '30px Arial'
    
    let currentY = 40
    messages.forEach((msg, index) => {
      const isSender = index % 2 === 0
      const padding = 20
      const textWidth = ctx.measureText(msg).width
      const bubbleWidth = textWidth + padding * 2
      
      const x = isSender ? width - bubbleWidth - 20 : 20
      
      // رسم الفقاعة
      ctx.fillStyle = isSender ? '#005c4b' : '#202c33'
      ctx.beginPath()
      ctx.roundRect(x, currentY, bubbleWidth, 50, 10)
      ctx.fill()

      // رسم النص
      ctx.fillStyle = '#e9edef'
      ctx.fillText(msg, x + padding, currentY + 33)

      currentY += lineHeight
    })

    const buffer = canvas.toBuffer('image/png')
    await conn.sendMessage(m.chat, { image: buffer, caption: '📱 Fake Chat Generator' }, { quoted: m })
    await m.react('✅')

  } catch (error) {
    console.error(error)
    await m.react('❌')
    m.reply('❌ Failed to generate fake chat.')
  }
}

handler.help = ['fakechat <msg1> | <msg2>']
handler.tags = ['tools']
handler.command = ['fakechat']
export default handler