let handler = async (m, { conn }) => {
    try {
        // إرسال الكاروسيل عبر المساعد المدمج m.replyCarousel المباشر في simple.js
        await m.replyCarousel({
            text: "🍊 Hey Fruit Lover! Order your tasty Ramadan food parcels now!",
            footer: "Food Market Store",
            cards: [
                {
                    image: { url: "https://images.unsplash.com/photo-1610832958506-aa56368176cf" },
                    title: "Tropical fruit box",
                    caption: "Tropical fruit box\n$109.00",
                    footer: "Food Market",
                    nativeFlow: [{ text: "Buy now", url: "https://example.com/tropical" }]
                },
                {
                    image: { url: "https://images.unsplash.com/photo-1550258987-190a2d41a8ba" },
                    title: "Pineapple box",
                    caption: "Pineapple box\n$59.00",
                    footer: "Food Market",
                    nativeFlow: [{ text: "Buy now", url: "https://example.com/pineapple" }]
                },
                {
                    image: { url: "https://images.unsplash.com/photo-1615485290382-441e4d049cb5" },
                    title: "Pomegranate box",
                    caption: "Pomegranate box\n$79.00",
                    footer: "Food Market",
                    nativeFlow: [{ text: "Buy now", url: "https://example.com/pomegranate" }]
                }
            ]
        })
    } catch (err) {
        await m.replyText('❌ حدث خطأ: ' + err.message)
    }
}

handler.help = ['carousel']
handler.tags = ['store']
handler.command = ['carousel', 'shop']

export default handler
