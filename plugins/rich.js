import { RichSubMessageType } from '@hiroosy/baileys-lite'

const sampleCards = [
  {
    title: 'Tabel',
    caption: 'Kirim data dalam format tabel native.',
    footer: 'Rich Response',
    nativeFlow: [{ text: 'Kirim Tabel', id: '#rich table' }]
  },
  {
    title: 'Code Block',
    caption: 'Kirim potongan kode dengan highlight.',
    footer: 'Rich Response',
    nativeFlow: [{ text: 'Kirim Kode', id: '#rich code' }]
  },
  {
    title: 'Markdown',
    caption: 'Kirim teks dengan tautan native.',
    footer: 'Rich Response',
    nativeFlow: [{ text: 'Kirim Markdown', id: '#rich markdown' }]
  }
]

let handler = async (m, { conn, command, args }) => {
  const mode = (args[0] || '').toLowerCase()

  if (command === 'buttons') {
    await m.replyButtons({
      text: 'Pilih salah satu tindakan di bawah ini.',
      footer: 'Demo tombol interaktif',
      buttons: [
        { text: 'Menu', id: '#menu' },
        { text: 'Status', id: '#ping' },
        { text: 'Owner', id: '#owner' }
      ]
    })
    return
  }

  if (command === 'carousel') {
    await m.replyCarousel({
      text: 'Contoh pesan carousel dengan beberapa kartu.',
      footer: 'Geser untuk melihat kartu lain',
      cards: sampleCards
    })
    return
  }

  if (command === 'rich') {
    if (mode === 'code') {
      await m.replyCode(
        [
          "import makeWASocket from '@hiroosy/baileys-lite'",
          '',
          'const sock = makeWASocket({})',
          "await sock.sendMessage(jid, { text: 'Halo' })"
        ].join('\n'),
        { language: 'javascript', title: 'Contoh Koneksi' }
      )
      return
    }
    if (mode === 'markdown') {
      await m.replyMarkdown(
        'Berikut tautan penting: [Dokumentasi](https://github.com/HirooSy/baileys-lite).'
      )
      return
    }
    if (mode === 'table') {
      await m.replyTable(
        'Perbandingan Runtime',
        ['Runtime', 'Engine', 'Kecepatan'],
        [
          ['Node.js', 'V8', 'Cepat'],
          ['Bun', 'JavaScriptCore', 'Sangat cepat'],
          ['Deno', 'V8', 'Cepat']
        ],
        { footer: 'Contoh tabel' }
      )
      return
    }
    await conn.sendRichMessage(
      m.chat,
      [
        { messageType: RichSubMessageType.TEXT, messageText: 'Laporan singkat penggunaan:' },
        {
          messageType: RichSubMessageType.TABLE,
          tableMetadata: {
            title: 'Statistik',
            rows: [
              { items: ['Metrik', 'Nilai'], isHeading: true },
              { items: ['Pesan', '128'] },
              { items: ['Plugin', '6'] }
            ]
          }
        },
        {
          messageType: RichSubMessageType.CODE,
          codeMetadata: {
            codeLanguage: 'javascript',
            codeBlocks: [{ highlightType: 0, codeContent: 'console.log("halo")' }]
          }
        }
      ],
      m.raw,
      { useMarkdown: true }
    )
    return
  }

  await m.reply(
    [
      'Demo interaktif:',
      '',
      '.buttons   - tombol cepat',
      '.carousel  - kartu geser',
      '.rich      - rich response gabungan',
      '.rich table - tabel native',
      '.rich code  - blok kode',
      '.rich markdown - tautan native'
    ].join('\n')
  )
}

handler.help = ['buttons', 'carousel', 'rich']
handler.tags = ['demo']
handler.command = ['buttons', 'carousel', 'rich']
handler.description = 'Demonstrasi tombol, carousel, dan rich response'

export default handler
