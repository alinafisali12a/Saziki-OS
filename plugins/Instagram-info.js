import { getJson } from 'serpapi'
import config from '../config.js'

let handler = async (m, { conn, args, usedPrefix, command }) => {
  const username = args[0]

  if (!username) {
    return conn.sendMessage(m.chat, {
      text: `🔍 *Instagram Profile Info*\n\nUsage:\n*${usedPrefix}${command} <username>*\n\nExample:\n*${usedPrefix}${command} a_moment.0s*`
    }, { quoted: m })
  }

  await conn.sendMessage(m.chat, { text: `⏳ Fetching info for *${username}*...` }, { quoted: m })

  try {
    // استخدام الدالة getJson وتغليفها في Promise
    const data = await new Promise((resolve, reject) => {
      getJson({
        engine: 'instagram_profile',
        profile_id: username,
        api_key: '39bb5467778b96cb087fbeb2b8d139286761d75987b1633b34c9eefa7c079145'
      }, (json) => {
        if (json.error) {
          reject(new Error(json.error))
        } else {
          resolve(json)
        }
      })
    })

    const profile = data.profile_results

    if (!profile) {
      return conn.sendMessage(m.chat, { text: '❌ Profile not found or account is private.' }, { quoted: m })
    }

    // تجهيز النص (Caption)
    const caption = `
👤 *Full Name:* ${profile.full_name || 'N/A'}
🆔 *Username:* @${profile.username}
✅ *Verified:* ${profile.is_verified ? 'Yes ✔️' : 'No'}
🔒 *Private:* ${profile.is_private ? 'Yes' : 'No'}
💼 *Professional:* ${profile.is_professional_account ? 'Yes' : 'No'}

📊 *Followers:* ${profile.followers?.toLocaleString() || 0}
👥 *Following:* ${profile.following?.toLocaleString() || 0}
🎬 *Has Reels:* ${profile.has_reels ? 'Yes' : 'No'}
`.trim()

    // إرسال صورة الملف الشخصي مع المعلومات
    await conn.sendMessage(m.chat, {
      image: { url: profile.profile_pic_url },
      caption: caption
    }, { quoted: m })

  } catch (error) {
    // التعامل مع الأخطاء (مثل انتهاء صلاحية المفتاح أو عدم وجود المستخدم)
    await conn.sendMessage(m.chat, {
      text: `❌ Error: ${error.message}`
    }, { quoted: m })
  }
}

handler.help = ['iginfo <username>']
handler.tags = ['tools']
handler.command = ['iginfo', 'igprofile']
handler.description = 'Get Instagram profile info using SerpApi'

export default handler