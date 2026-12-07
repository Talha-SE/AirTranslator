const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const { togglePersonalTranslation, getPersonalTranslationProfile } = require('../services/databaseService');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('personalbuddy')
        .setDescription('Configure Personal Translation Buddy for your account (works in DMs & any server)')
        .addBooleanOption(option =>
            option.setName('enabled')
                .setDescription('Enable or disable personal translation buddy')
                .setRequired(true))
        .addStringOption(option =>
            option.setName('languages')
                .setDescription('Comma-separated list of languages to translate to (e.g., "korean,spanish,french")')
                .setRequired(false))
        .addStringOption(option =>
            option.setName('delivery')
                .setDescription('Where to show your personal translations')
                .addChoices(
                    { name: 'Hidden in chat (Only you see it)', value: 'ephemeral' },
                    { name: 'Send privately to Bot DM', value: 'dm' }
                )
                .setRequired(false))
        .setContexts(0, 1, 2)    // GUILD=0, BOT_DM=1, PRIVATE_CHANNEL=2
        .setIntegrationTypes(0, 1), // GUILD_INSTALL=0, USER_INSTALL=1

    async execute(interaction) {
        const enabled = interaction.options.getBoolean('enabled');
        const languagesInput = interaction.options.getString('languages');
        const deliveryInput = interaction.options.getString('delivery');
        const userId = interaction.user.id;

        try {
            const existing = await getPersonalTranslationProfile(userId);
            const deliveryMode = deliveryInput || existing?.deliveryMode || 'ephemeral';

            // Parse languages if provided, otherwise preserve existing or fall back to defaults
            let targetLanguages = [];
            if (enabled && languagesInput) {
                targetLanguages = languagesInput.toLowerCase()
                    .split(',')
                    .map(lang => lang.trim())
                    .filter(lang => lang.length > 0);
            } else if (enabled && Array.isArray(existing?.targetLanguages) && existing.targetLanguages.length > 0) {
                targetLanguages = existing.targetLanguages;
            }

            if (enabled && targetLanguages.length === 0) {
                targetLanguages = ['korean', 'spanish', 'english'];
            }

            // Update personal translation settings
            const result = await togglePersonalTranslation(userId, enabled, targetLanguages, deliveryMode);
            
            if (!result) {
                return interaction.reply({
                    content: '❌ There was an error updating your personal translation buddy settings.',
                    flags: MessageFlags.Ephemeral
                });
            }

            // Create response embed with improved design
            const deliveryLabel = deliveryMode === 'dm'
                ? '📩 **Bot DM** — sent privately to your DM with Air Translator'
                : '👁️ **Hidden In-Chat** — shown inline, visible only to you';

            const embed = new EmbedBuilder()
                .setColor(enabled ? '#10b981' : '#ef4444')
                .setTitle(`${enabled ? '✅' : '❌'} Personal Translation Buddy ${enabled ? 'Activated' : 'Deactivated'}`)
                .setDescription(enabled ?
                    `🎉 **Your personal translator is active on your Discord account!**\n\n> Works in **1-on-1 DMs, Group DMs, and any server** — no server setup needed.` :
                    `> Your personal translation buddy has been deactivated.`)
                .addFields(
                    {
                        name: `${enabled ? '🚀' : '💭'} How It Works`,
                        value: enabled ?
                            '**1️⃣ Right-click / Long-press** any message → **Apps → Translate**\n**2️⃣ Or react** with a flag emoji (🇰🇷 🇪🇸 🇫🇷) in any server with the bot\n**3️⃣ Private to you** — works anywhere, independent of server settings' :
                            '> Personal translation feature is now inactive. Use `/personalbuddy enabled:true` to reactivate.',
                        inline: false
                    }
                );

            if (enabled) {
                embed.addFields(
                    {
                        name: '🎯 Your Target Languages',
                        value: `> **${targetLanguages.map(lang =>
                            `${lang.charAt(0).toUpperCase() + lang.slice(1)}`).join(' • ')}**`,
                        inline: false
                    },
                    {
                        name: '📬 Delivery Mode',
                        value: `> ${deliveryLabel}`,
                        inline: false
                    }
                );
            }

            embed
                .setFooter({ 
                    text: `Personal Translation Buddy • ${interaction.user.username}`,
                    iconURL: interaction.user.displayAvatarURL()
                })
                .setTimestamp();

            // Optionally show a "Personal Buddy App" button that opens an external
            // OAuth/authorize or dashboard URL, if configured via env.
            const components = [];
            const authUrl = process.env.PERSONAL_BUDDY_AUTH_URL;
            if (authUrl && typeof authUrl === 'string' && authUrl.trim().length > 0) {
                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setLabel('Open Personal Buddy App')
                        .setStyle(ButtonStyle.Link)
                        .setURL(authUrl.trim())
                );
                components.push(row);
            }

            const replyPayload = {
                embeds: [embed],
                flags: MessageFlags.Ephemeral
            };

            if (components.length > 0) {
                replyPayload.components = components;
            }

            return interaction.reply(replyPayload);
            
        } catch (error) {
            console.error('Error in personal buddy command:', error);
            return interaction.reply({
                content: '❌ There was an error processing your personal translation buddy settings.',
                flags: MessageFlags.Ephemeral
            });
        }
    }
};
