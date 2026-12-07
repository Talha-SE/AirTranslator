const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } = require('discord.js');
const { togglePersonalTranslation, getPersonalTranslationProfile } = require('../services/databaseService');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('personalbuddy')
        .setDescription('Enable Personal Buddy with your output language (works in DMs, Group DMs & any server)')
        .addStringOption(option =>
            option.setName('language')
                .setDescription('Output language to translate messages into (e.g., "english", "spanish", "korean")')
                .setRequired(false))
        .addBooleanOption(option =>
            option.setName('enabled')
                .setDescription('Enable or disable Personal Translation Buddy (defaults to true)')
                .setRequired(false))
        .addStringOption(option =>
            option.setName('delivery')
                .setDescription('Where to show your translations')
                .addChoices(
                    { name: 'Hidden in chat (Only you see it)', value: 'ephemeral' },
                    { name: 'Send privately to Bot DM', value: 'dm' }
                )
                .setRequired(false))
        .setContexts(0, 1, 2)    // GUILD=0, BOT_DM=1, PRIVATE_CHANNEL=2
        .setIntegrationTypes(0, 1), // GUILD_INSTALL=0, USER_INSTALL=1

    async execute(interaction) {
        const enabledOpt = interaction.options.getBoolean('enabled');
        const enabled = enabledOpt !== null ? enabledOpt : true;
        const languageInput = interaction.options.getString('language');
        const deliveryInput = interaction.options.getString('delivery');
        const userId = interaction.user.id;

        try {
            const existing = await getPersonalTranslationProfile(userId);
            const deliveryMode = deliveryInput || existing?.deliveryMode || 'ephemeral';

            let outputLanguage = '';
            if (enabled && languageInput) {
                outputLanguage = languageInput.toLowerCase().split(',')[0].trim();
            } else if (enabled && Array.isArray(existing?.targetLanguages) && existing.targetLanguages.length > 0) {
                outputLanguage = existing.targetLanguages[0].toLowerCase().trim();
            }

            if (enabled && !outputLanguage) {
                outputLanguage = 'english';
            }

            const targetLanguages = outputLanguage ? [outputLanguage] : [];
            const result = await togglePersonalTranslation(userId, enabled, targetLanguages, deliveryMode);

            if (!result) {
                return interaction.reply({
                    content: '❌ There was an error updating your Personal Translation Buddy settings.',
                    flags: MessageFlags.Ephemeral
                });
            }

            const displayLang = outputLanguage
                ? outputLanguage.charAt(0).toUpperCase() + outputLanguage.slice(1)
                : 'English';

            const deliveryLabel = deliveryMode === 'dm'
                ? '📩 **Bot DM** — sent privately to your DM with Air Translator'
                : '👁️ **Hidden In-Chat** — shown inline, visible only to you';

            const embed = new EmbedBuilder()
                .setColor(enabled ? '#10b981' : '#ef4444')
                .setTitle(`${enabled ? '✅' : '❌'} Personal Translation Buddy ${enabled ? 'Activated' : 'Deactivated'}`)
                .setDescription(enabled
                    ? '🎉 **Active on your personal Discord account!**\n\n> Works in **1-on-1 DMs, Group DMs, and any server** — only for you, without affecting anyone else or needing a server setup.'
                    : '> Personal Translation Buddy has been deactivated for your account.')
                .addFields({
                    name: `${enabled ? '🚀' : '💭'} How to Use`,
                    value: enabled
                        ? '**1️⃣ Right-click** (Desktop) or **Long-press** (Mobile) on any message\n**2️⃣ Tap `Apps` → `Translate`**\n**3️⃣ Read privately** — input language is auto-detected automatically'
                        : '> Run `/personalbuddy enabled:true language:"english"` anytime to reactivate.',
                    inline: false
                });

            if (enabled) {
                embed.addFields(
                    {
                        name: '🎯 Output Language',
                        value: `> **${displayLang}** *(input language is auto-detected)*`,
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

            const components = [];
            const authUrl = process.env.PERSONAL_BUDDY_AUTH_URL ||
                'https://discord.com/oauth2/authorize?client_id=1380177061032759416&integration_type=1&scope=applications.commands';
            if (authUrl && typeof authUrl === 'string' && authUrl.trim().length > 0) {
                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder()
                        .setLabel('Add App to My Account')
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
                content: '❌ There was an error processing your Personal Translation Buddy settings.',
                flags: MessageFlags.Ephemeral
            });
        }
    }
};
