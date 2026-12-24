let handler = async (m, { conn, command }) => {
    if (command === 'testnew') {
        // 1. اختبار الأزرار التفاعلية المتقدمة مع Native Flow والعروض (Offer)
        await m.reply({
            text: '🗄️ Interactive Native Flow Test!',
            footer: '@hiroosy/baileys-lite',
            offerText: '🏷️ Newest Ramadan Coupon!',
            offerCode: 'RAMADAN2026',
            offerUrl: 'https://example.com',
            nativeFlow: [
                {
                    text: '👋🏻 Greeting',
                    id: '#Greeting',
                    icon: 'review'
                },
                {
                    text: '📞 Call Support',
                    call: '+212600000000'
                },
                {
                    text: '🌐 Open Website',
                    url: 'https://google.com',
                    useWebview: true
                },
                {
                    text: '📋 Copy Code',
                    copy: 'RAMADAN2026'
                }
            ]
        });
    } 
    else if (command === 'testcarousel2') {
        // 2. اختبار الكاروسيل الأفقي المتقدم بالبطاقات المتعددة
        await m.reply({
            text: '🗂️ Interactive with Advanced Carousel!',
            footer: '@hiroosy/baileys-lite',
            cards: [
                {
                    image: { url: 'https://images.unsplash.com/photo-1610832958506-aa56368176cf' },
                    caption: '🖼️ Tropical Fruit Box',
                    footer: '🏷️ Food Market',
                    nativeFlow: [
                        {
                            text: '🌐 View Details',
                            url: 'https://example.com/tropical',
                            useWebview: true
                        }
                    ]
                },
                {
                    image: { url: 'https://images.unsplash.com/photo-1550258987-190a2d41a8ba' },
                    caption: '🖼️ Pineapple Box',
                    footer: '🏷️ Food Market',
                    nativeFlow: [
                        {
                            text: '🛒 Buy Now',
                            id: '#BuyPineapple',
                            icon: 'default'
                        }
                    ]
                }
            ]
        });
    }
}

handler.help = ['testnew', 'testcarousel2']
handler.tags = ['test']
handler.command = ['testnew', 'testcarousel2']
handler.description = 'تجربة التعريفات الجديدة والأزرار المتقدمة'

export default handler
