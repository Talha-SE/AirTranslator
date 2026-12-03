const GUMROAD_URL = process.env.GUMROAD_URL || 'https://brevios.gumroad.com/l/airtranslator';

const UNLIMITED_USAGE_OFFER_TEMPLATE = {
    title: '🚀 Unlimited Usage Offer',
    content: `Get the most out of our service by purchasing a **subscription** and enjoy **unlimited usage every month**.

🔒 **Secure payment via our official Gumroad page (instant automated activation):**
${GUMROAD_URL}

🎁 **Get Started:**
Subscribe now and enter your **Discord User ID** and **Discord Server ID** at checkout for instant activation:
${GUMROAD_URL}

✨ **Note:** If you’ve already subscribed, your server's premium access activates automatically.`.trim(),
    color: '#f59e0b'
};

function getUnlimitedUsageOfferTemplate() {
    return {
        ...UNLIMITED_USAGE_OFFER_TEMPLATE
    };
}

module.exports = {
    UNLIMITED_USAGE_OFFER_TEMPLATE,
    getUnlimitedUsageOfferTemplate
};
