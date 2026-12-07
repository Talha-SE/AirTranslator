const GUMROAD_URL = process.env.GUMROAD_URL || 'https://brevios.gumroad.com/l/airtranslator';
const WEBSITE_BASE_URL = (process.env.WEBSITE_URL || process.env.DASHBOARD_URL || 'https://airtranslator.brevios.com').replace(/\/+$/, '');

function buildOfferGumroadUrl({ serverId = '', userId = '', serverName = '' } = {}) {
    if (!serverId && !userId) {
        return GUMROAD_URL;
    }
    const params = new URLSearchParams({ source: 'discord_limit_dm' });
    if (serverId) params.set('serverId', String(serverId));
    if (userId) params.set('userId', String(userId));
    if (serverName) params.set('serverName', String(serverName));
    return `${WEBSITE_BASE_URL}/gumroad-redirect?${params.toString()}`;
}

function buildOfferContent(targetUrl) {
    return `Get the most out of our service by purchasing a **subscription** and enjoy **unlimited usage every month**.

🔒 **Secure payment via our official Gumroad page (instant automated activation):**
${targetUrl}

🎁 **Get Started:**
Subscribe now—your **Discord Server ID** is pre-filled automatically for instant activation:
${targetUrl}

✨ **Note:** If you’ve already subscribed, your server's premium access activates automatically.`.trim();
}

const UNLIMITED_USAGE_OFFER_TEMPLATE = {
    title: '🚀 Unlimited Usage Offer',
    content: buildOfferContent(GUMROAD_URL),
    color: '#f59e0b'
};

function getUnlimitedUsageOfferTemplate(options = {}) {
    const targetUrl = buildOfferGumroadUrl(options);
    return {
        ...UNLIMITED_USAGE_OFFER_TEMPLATE,
        content: buildOfferContent(targetUrl)
    };
}

module.exports = {
    UNLIMITED_USAGE_OFFER_TEMPLATE,
    getUnlimitedUsageOfferTemplate,
    buildOfferGumroadUrl
};
