const PendingTranslation = require('../models/PendingTranslation');
const mistralService = require('./mistralService');

class TranslationQueueService {
    constructor() {
        this.maxRetries = 3;
        this.apiKeys = [
            process.env.MISTRAL_API_KEY, // Primary API key
            process.env.MISTRAL_API_KEY_2, // Secondary API key
            process.env.MISTRAL_API_KEY_3,
            process.env.MISTRAL_API_KEY_4,
            process.env.MISTRAL_API_KEY_5,
            process.env.MISTRAL_API_KEY_6
        ].filter(Boolean);
        this.currentApiIndex = 0;
    }

    /**
     * Returns the next API key using round-robin rotation.
     * Each new request gets the next key in sequence, cycling back to the start.
     * Returns an array of all keys starting from the rotated index for failover.
     * @returns {string[]} Array of API keys, first one is the primary for this request
     */
    getNextApiKey() {
        const keys = this.apiKeys.length > 0 ? this.apiKeys : [process.env.MISTRAL_API_KEY];
        const start = this.currentApiIndex % keys.length;
        const primaryKeyNumber = (start + 1); // 1-based key number
        this.currentApiIndex = (this.currentApiIndex + 1) % keys.length;
        // Return keys starting from current index, wrapping around
        const rotated = [];
        for (let i = 0; i < keys.length; i++) {
            rotated.push(keys[(start + i) % keys.length]);
        }
        return { keys: rotated, keyIndex: primaryKeyNumber, totalKeys: keys.length };
    }
    /**
     * Translates content to multiple languages with NVIDIA Nemotron 3.5 as the primary model,
     * seamlessly falling back to the 6 rotating Mistral API keys (with mistral-code-latest) if NVIDIA fails.
     */
    async translateWithFailover(content, targetLanguages, sourceLanguage = null, toneSettings = null) {
        // 1. Primary: NVIDIA Nemotron 3.5 Super VL (ultra-fast, using 1 NVIDIA API key)
        if (process.env.NVIDIA_API_KEY) {
            try {
                console.log(`🚀 [Auto-Translation] Primary attempt using NVIDIA Nemotron 3.5 (${targetLanguages.length} languages)`);
                const result = await mistralService.translateTextToMultipleLanguages(
                    content,
                    targetLanguages,
                    sourceLanguage,
                    toneSettings,
                    undefined, // Routes to NVIDIA_API_KEY
                    'nvidia/nemotron-3.5-super-vl-120b-a12b'
                );
                if (result && Object.keys(result).length > 0) {
                    console.log(`✅ [Auto-Translation] Primary NVIDIA success: ${Object.keys(result).length} translations`);
                    return result;
                }
            } catch (nvidiaErr) {
                console.warn(`⚠️ [Auto-Translation] Primary NVIDIA model failed (${nvidiaErr?.message}). Falling back to Mistral multi-key pool...`);
            }
        }

        // 2. Fallback: Rotating pool of 6 Mistral API keys with mistral-code-latest
        const { keys: activeApiKeys, keyIndex, totalKeys } = this.getNextApiKey();
        let lastError = null;

        for (let i = 0; i < activeApiKeys.length; i++) {
            const apiKey = activeApiKeys[i];
            const keySuffix = apiKey ? apiKey.slice(-4) : 'undefined';
            try {
                console.log(`🔄 [Auto-Translation Fallback] Translating using Mistral Key ${keyIndex} of ${totalKeys} (***${keySuffix}) with mistral-code-latest`);
                const result = await mistralService.translateTextToMultipleLanguages(
                    content,
                    targetLanguages,
                    sourceLanguage,
                    toneSettings,
                    apiKey,
                    'mistral-code-latest'
                );
                if (result && Object.keys(result).length > 0) {
                    console.log(`✅ [Auto-Translation Fallback] Success with Mistral Key ${keyIndex} of ${totalKeys} (***${keySuffix}): ${Object.keys(result).length} translations`);
                    return result;
                }
            } catch (mistralErr) {
                lastError = mistralErr;
                const isLast = i === activeApiKeys.length - 1;
                if (!isLast) {
                    const nextSuffix = activeApiKeys[i + 1] ? activeApiKeys[i + 1].slice(-4) : 'undefined';
                    console.warn(`⚠️ [Auto-Translation Fallback] Mistral Key ${keyIndex} (***${keySuffix}) failed (${mistralErr?.message}), trying next key (***${nextSuffix})...`);
                } else {
                    console.error(`❌ [Auto-Translation Fallback] All Mistral fallback keys exhausted. Last error: ${mistralErr?.message}`);
                }
            }
        }

        if (lastError) throw lastError;
        return {};
    }


    /**
     * Adds a message to the translation queue
     * @param {Object} messageData - The message data to queue
     * @param {string} messageData.messageId - Discord message ID
     * @param {string} messageData.channelId - Discord channel ID
     * @param {string} messageData.serverId - Discord server ID
     * @param {string} messageData.content - Message content
     * @param {string} [messageData.sourceLanguage] - Detected source language
     * @param {string[]} [messageData.targetLanguages] - Target languages for translation
     * @returns {Promise<Object>} The queued message document
     */
    async queueMessage(messageData) {
        try {
            const queuedMessage = new PendingTranslation({
                messageId: messageData.messageId,
                channelId: messageData.channelId,
                serverId: messageData.serverId,
                content: messageData.content,
                sourceLanguage: messageData.sourceLanguage,
                targetLanguages: messageData.targetLanguages
            });

            return await queuedMessage.save();
        } catch (error) {
            console.error('Error queuing message:', error);
            throw error;
        }
    }

    /**
     * Processes pending translations
     * @param {Function} translator - Translation function (message, targetLanguage) => Promise<translation>
     */
    async processQueue(translator) {
        try {
            const pendingMessages = await PendingTranslation.find({
                status: { $in: ['pending', 'failed'] },
                attempts: { $lt: this.maxRetries }
            }).sort({ createdAt: 1 }).limit(10);

            for (const message of pendingMessages) {
                try {
                    message.status = 'processing';
                    message.attempts += 1;
                    message.lastAttemptAt = new Date();
                    await message.save();

                    const translations = await this.translateWithFailover(
                        message.content,
                        message.targetLanguages,
                        message.sourceLanguage || null,
                        null
                    );

                    // Process translations
                    for (const [language, translation] of Object.entries(translations)) {
                        if (translation && translation.length > 0) {
                            console.log(`✅ [API ${this.currentApiIndex}] Translated to ${language}`);
                            // TODO: Send translation to Discord
                            console.log(`Translated message ${message.messageId} to ${language}:`, translation);
                        }
                    }

                    message.status = 'completed';
                    await message.save();
                    console.log(`Completed processing message ${message.messageId}`);
                } catch (error) {
                    console.error(`❌ Error processing message ${message.messageId}:`, error);
                    message.status = 'failed';
                    await message.save();
                }
            }
            console.log('Finished processing batch');
        } catch (error) {
            console.error('❌ Error processing translation queue:', error);
        }
    }

    /**
     * Starts periodic queue processing
     * @param {Function} translator - Translation function
     * @param {number} [interval=30000] - Processing interval in ms (default: 30s)
     */
    startQueueProcessor(translator, interval = 30000) {
        console.log('Starting translation queue processor with interval:', interval, 'ms');
        console.log('Available API keys:', this.apiKeys.map(k => k ? '***' + k.slice(-4) : 'null'));
        this.queueInterval = setInterval(
            () => this.processQueue(translator),
            interval
        );
    }

    /**
     * Stops periodic queue processing
     */
    stopQueueProcessor() {
        if (this.queueInterval) {
            clearInterval(this.queueInterval);
        }
    }
}

module.exports = new TranslationQueueService();
