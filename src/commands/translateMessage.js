const { ContextMenuCommandBuilder, ApplicationCommandType, MessageFlags } = require('discord.js');
const axios = require('axios');
const { getPersonalTranslationSettings, recordPersonalTranslation } = require('../services/databaseService');
const { getLanguageDisplayName, getLanguageFlag } = require('../utils/flagMapping');

// Dedicated NVIDIA configuration for Personal Buddy (same model for primary & retry)
const NVIDIA_API_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const NVIDIA_API_KEY = process.env.NVIDIA_API_KEY || '';
const PERSONAL_BUDDY_NVIDIA_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

/**
 * Translate text using the dedicated NVIDIA model (and retry with the same NVIDIA model).
 * Auto-detects input language, preserves line breaks/spacing and speaker tone,
 * and smartly fixes minor typos, wrong words, or grammatical pronouns without changing meaning.
 *
 * @param {string} text
 * @param {string} outputLanguage
 * @param {number} [maxRetries=3]
 * @returns {Promise<string>}
 */
async function translateWithPersonalBuddyNvidia(text, outputLanguage, maxRetries = 3) {
    if (!NVIDIA_API_KEY) {
        throw new Error('NVIDIA_API_KEY is not configured');
    }

    const displayOutputLang = getLanguageDisplayName(outputLanguage) || outputLanguage;

    const systemPrompt = [
        `You are a smart personal translation assistant.`,
        `Auto-detect the input language of the user's message and translate it into ${displayOutputLang}.`,
        `Rules:`,
        `1. Keep the exact tone, intent, line breaks, and spacing of the original message.`,
        `2. Smartly fix obvious typos, spelling mistakes, wrong words, or broken grammatical pronouns in the source text if needed so the translation reads naturally, without adding or changing anything else.`,
        `3. Preserve mentions (<@...>, <#...>, <@&...>), URLs, emojis, and code formatting as-is.`,
        `4. If the message is already in ${displayOutputLang} and has no errors to fix, return it cleanly as-is.`,
        `5. Output ONLY the translated text — no explanations, no quotes, no labels.`
    ].join('\n');

    const payload = {
        model: PERSONAL_BUDDY_NVIDIA_MODEL,
        messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: text }
        ],
        temperature: 0.1,
        max_tokens: 2048,
        reasoning_effort: 'none'
    };

    let lastError = null;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            const response = await axios.post(NVIDIA_API_URL, payload, {
                headers: {
                    'Authorization': `Bearer ${NVIDIA_API_KEY}`,
                    'Content-Type': 'application/json'
                },
                timeout: 25000
            });

            const content = response?.data?.choices?.[0]?.message?.content;
            if (content && content.trim()) {
                return content.trim();
            }
            throw new Error('Empty response from NVIDIA model');
        } catch (err) {
            lastError = err;
            const status = err?.response?.status;
            const retryable = !status || status === 429 || status >= 500;
            console.warn(`[PersonalBuddy] NVIDIA attempt ${attempt}/${maxRetries} failed:`, err?.message || err);
            if (!retryable || attempt === maxRetries) break;
            await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
        }
    }

    throw lastError || new Error('Personal Buddy translation failed');
}

module.exports = {
    data: new ContextMenuCommandBuilder()
        .setName('Translate')
        .setType(ApplicationCommandType.Message)
        .setContexts(0, 1, 2)    // GUILD=0, BOT_DM=1, PRIVATE_CHANNEL=2
        .setIntegrationTypes(0, 1), // GUILD_INSTALL=0, USER_INSTALL=1

    async execute(interaction) {
        const userId = interaction.user.id;
        const message = interaction.options.getMessage('message');

        try {
            const personalSettings = await getPersonalTranslationSettings(userId);

            if (!personalSettings || !personalSettings.enabled) {
                return interaction.reply({
                    content: '❌ Personal Translation Buddy is not enabled on your account.\n\nRun `/personalbuddy enabled:true language:english` (or enable it on the dashboard) first.',
                    flags: MessageFlags.Ephemeral
                });
            }

            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            const outputLanguage = (Array.isArray(personalSettings.targetLanguages) && personalSettings.targetLanguages.length > 0)
                ? personalSettings.targetLanguages[0].toLowerCase()
                : 'english';
            const deliveryMode = personalSettings.deliveryMode === 'dm' ? 'dm' : 'ephemeral';

            const content = message?.content?.trim();
            if (!content) {
                return interaction.editReply({ content: '❌ This message has no text content to translate.' });
            }

            const translated = await translateWithPersonalBuddyNvidia(content, outputLanguage);
            const flag = getLanguageFlag(outputLanguage);
            const displayLang = getLanguageDisplayName(outputLanguage);
            const formatted = `${flag ? `${flag} ` : ''}**${displayLang}**\n${translated.length > 1800 ? `${translated.substring(0, 1797)}...` : translated}`;

            if (deliveryMode === 'dm') {
                try {
                    await interaction.user.send({ content: formatted });
                    await interaction.editReply({ content: '✅ Translation sent to your DMs!' });
                } catch (dmErr) {
                    console.warn('Cannot DM user:', interaction.user.username, dmErr.message);
                    await interaction.editReply({ content: formatted });
                }
            } else {
                await interaction.editReply({ content: formatted });
            }

            await recordPersonalTranslation(userId);
        } catch (error) {
            console.error('Error in Personal Buddy Translate command:', error);
            const msg = '❌ There was an error translating this message. Please try again.';
            if (interaction.deferred) {
                await interaction.editReply({ content: msg }).catch(() => {});
            } else {
                await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
            }
        }
    }
};
