const Payment = require('../../models/Payment');
const monetizationService = require('../../services/monetizationService');

function extractGumroadField(data, candidates) {
    if (!data || typeof data !== 'object') return '';
    for (const key of candidates) {
        if (data[key] !== undefined && data[key] !== null && String(data[key]).trim() !== '') {
            return String(data[key]).trim();
        }
        const bracketKey = `custom_fields[${key}]`;
        if (data[bracketKey] !== undefined && data[bracketKey] !== null && String(data[bracketKey]).trim() !== '') {
            return String(data[bracketKey]).trim();
        }
        const urlParamKey = `url_params[${key}]`;
        if (data[urlParamKey] !== undefined && data[urlParamKey] !== null && String(data[urlParamKey]).trim() !== '') {
            return String(data[urlParamKey]).trim();
        }
    }
    // Check nested url_params or custom_fields if parsed as object/JSON
    for (const containerKey of ['custom_fields', 'url_params']) {
        let container = data[containerKey];
        if (typeof container === 'string') {
            try { container = JSON.parse(container); } catch { container = null; }
        }
        if (container && typeof container === 'object') {
            for (const key of candidates) {
                if (container[key] !== undefined && container[key] !== null && String(container[key]).trim() !== '') {
                    return String(container[key]).trim();
                }
            }
        }
    }
    return '';
}

function resolveGumroadPlanDuration(data) {
    const recurrence = String(data.recurrence || '').toLowerCase().trim();
    const variantText = String(data.variants || data['variants[]'] || data.variant || '').toLowerCase();
    const productText = String(data.product_name || '').toLowerCase();
    const combined = `${recurrence} ${variantText} ${productText}`;

    // Check explicit day counts like "60 days", "30 days", "90 days"
    const dayMatch = combined.match(/(\d+)\s*[- ]?\s*day/);
    if (dayMatch) {
        const days = parseInt(dayMatch[1], 10);
        if (Number.isFinite(days) && days > 0) {
            let planType = 'Custom';
            if (days >= 28 && days <= 32) planType = 'Monthly';
            else if (days >= 85 && days <= 95) planType = 'Quarterly';
            else if (days >= 175 && days <= 185) planType = 'Biannual';
            else if (days >= 360) planType = 'Yearly';
            return { durationDays: days + 1, planType };
        }
    }

    if (combined.includes('2 year') || combined.includes('every 2 years') || combined.includes('biennial')) {
        return { durationDays: 731, planType: 'Yearly' };
    }
    if (recurrence === 'yearly' || combined.includes('year') || combined.includes('annual')) {
        return { durationDays: 366, planType: 'Yearly' };
    }
    if (recurrence === 'biannually' || combined.includes('6 month') || combined.includes('biannual')) {
        return { durationDays: 181, planType: 'Biannual' };
    }
    if (recurrence === 'quarterly' || combined.includes('quarter') || combined.includes('3 month')) {
        return { durationDays: 91, planType: 'Quarterly' };
    }
    if (combined.includes('2 month')) {
        return { durationDays: 61, planType: 'Custom' };
    }

    return { durationDays: 31, planType: 'Monthly' };
}

function resolveGumroadTierName(data, rawPriceCents) {
    const variantText = String(data.variants || data['variants[]'] || data.variant || '').toLowerCase();
    if (variantText.includes('starter')) return 'Starter Plan – 3 Servers';
    if (variantText.includes('lite')) return 'Lite Plan – 3 Servers';
    if ([700, 2000, 4000, 8000, 15000].includes(rawPriceCents)) {
        return 'Starter Plan – 3 Servers';
    }
    return 'Lite Plan – 3 Servers';
}

async function notifyAdminForGumroadEvent(payment, eventLabel) {
    try {
        const client = global.discordClient;
        const adminUserId = process.env.ADMIN_NOTIFY_USER_ID;
        if (!client || !adminUserId) return;

        const adminUser = await client.users.fetch(adminUserId);
        if (!adminUser) return;

        const embed = {
            color: payment?.status === 'active' ? 0x10b981 : 0xef4444,
            title: `💳 Gumroad ${eventLabel}`,
            fields: [
                { name: 'Discord User ID', value: payment?.discordUserId || 'N/A', inline: true },
                { name: 'Discord Server ID', value: payment?.discordServerId || 'N/A', inline: true },
                { name: 'Status', value: payment?.status || 'N/A', inline: true },
                { name: 'Plan', value: `${payment?.planType || 'Monthly'} (${payment?.durationDays || 30}d)`, inline: true },
                { name: 'Price', value: payment?.price || 'N/A', inline: true },
                { name: 'Payment ID', value: payment?.paymentId || 'N/A', inline: true }
            ],
            timestamp: new Date().toISOString(),
            footer: { text: 'Air Translator • Gumroad Automation' }
        };

        await adminUser.send({ embeds: [embed] }).catch(() => {});
    } catch (error) {
        console.warn('Failed to notify admin for Gumroad event:', error?.message || error);
    }
}

async function notifyAdminForPatreonSubmission(payment) {
    try {
        const client = global.discordClient;
        const adminUserId = process.env.ADMIN_NOTIFY_USER_ID;

        if (!client || !adminUserId) {
            return;
        }

        const submittedAt = payment?.createdAt ? new Date(payment.createdAt) : new Date();
        const timestampSeconds = Math.floor(submittedAt.getTime() / 1000);

        const embed = {
            color: 0x8b5cf6,
            title: '📥 Patreon Payment Details',
            description: 'A user submitted Patreon payment details from the pricing popup.',
            fields: [
                { name: 'Discord User', value: payment?.discordUsername || 'N/A', inline: true },
                { name: 'Server Name', value: payment?.discordServerName || 'N/A', inline: true },
                { name: 'Status', value: payment?.status || 'patreon', inline: true },
                { name: 'Plan', value: `${payment?.planName || 'Patreon'} (${payment?.planType || 'Monthly'})`, inline: true },
                { name: 'Price', value: payment?.price || 'N/A', inline: true },
                { name: 'Payment ID', value: payment?.paymentId || 'N/A', inline: true },
                { name: 'Submitted At', value: `<t:${timestampSeconds}:F>`, inline: false }
            ],
            timestamp: submittedAt.toISOString(),
            footer: { text: 'Air Translator • Admin Alert' }
        };

        const adminUser = await client.users.fetch(adminUserId);
        if (!adminUser) {
            return;
        }

        await adminUser.send({ embeds: [embed] }).catch(async () => {
            await adminUser.send(
                `📥 Patreon Payment Details\n` +
                `Discord User: ${payment?.discordUsername || 'N/A'}\n` +
                `Server Name: ${payment?.discordServerName || 'N/A'}\n` +
                `Status: ${payment?.status || 'patreon'}\n` +
                `Plan: ${payment?.planName || 'Patreon'} (${payment?.planType || 'Monthly'})\n` +
                `Price: ${payment?.price || 'N/A'}\n` +
                `Payment ID: ${payment?.paymentId || 'N/A'}\n` +
                `Submitted At: ${submittedAt.toISOString()}`
            );
        });
    } catch (error) {
        console.warn('Failed to notify admin for Patreon submission:', error?.message || error);
    }
}

/**
 * Parse POST data helper
 */
function parsePostData(req) {
    return new Promise((resolve) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk.toString(); });
        req.on('end', () => {
            try {
                const contentType = req.headers['content-type'] || '';
                if (contentType.includes('application/json')) {
                    resolve(JSON.parse(body));
                } else if (contentType.includes('application/x-www-form-urlencoded')) {
                    const params = new URLSearchParams(body);
                    const data = {};
                    for (const [key, value] of params) {
                        data[key] = value;
                    }
                    resolve(data);
                } else {
                    resolve({ body });
                }
            } catch {
                resolve({ body });
            }
        });
    });
}

/**
 * Get all payments with pagination and filtering
 */
async function getPayments(req, res) {
    try {
        const urlParts = new URL(req.url, `http://${req.headers.host}`);
        const page = parseInt(urlParts.searchParams.get('page')) || 1;
        const limit = parseInt(urlParts.searchParams.get('limit')) || 50;
        const status = urlParts.searchParams.get('status');
        const planType = urlParts.searchParams.get('planType');
        const search = urlParts.searchParams.get('search');

        const skip = (page - 1) * limit;
        
        // Build query
        const query = {};
        if (status) query.status = status;
        if (planType) query.planType = planType;
        if (search) {
            query.$or = [
                { discordUsername: { $regex: search, $options: 'i' } },
                { discordServerName: { $regex: search, $options: 'i' } }
            ];
        }

        const [payments, total] = await Promise.all([
            Payment.find(query)
                .sort({ paymentDate: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            Payment.countDocuments(query)
        ]);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            success: true,
            payments,
            pagination: {
                page,
                limit,
                total,
                pages: Math.ceil(total / limit)
            }
        }));
    } catch (error) {
        console.error('Error fetching payments:', error);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: error.message }));
    }
}

/**
 * Get payment statistics
 */
async function getPaymentStats(req, res) {
    try {
        const confirmedStatuses = ['completed', 'active', 'cancelled', 'expired'];
        const [
            totalPayments,
            activeSubscriptions,
            cancelledOrExpired,
            paidRecords,
            recentPayments
        ] = await Promise.all([
            Payment.countDocuments({ status: { $in: confirmedStatuses } }),
            Payment.countDocuments({ status: 'active' }),
            Payment.countDocuments({ status: { $in: ['cancelled', 'expired'] } }),
            Payment.find({ status: { $in: ['completed', 'active', 'cancelled'] } }).select('price planType').lean(),
            Payment.find({ status: { $in: confirmedStatuses } })
                .sort({ updatedAt: -1, paymentDate: -1 })
                .limit(10)
                .lean()
        ]);

        const totalRevenue = paidRecords.reduce((sum, p) => {
            const num = parseFloat(String(p.price || '').replace(/[^0-9.]/g, ''));
            return sum + (Number.isFinite(num) ? num : 0);
        }, 0);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            success: true,
            stats: {
                totalPayments,
                activeSubscriptions,
                cancelledOrExpired,
                estimatedMonthlyRevenue: totalRevenue,
                recentPayments
            }
        }));
    } catch (error) {
        console.error('Error fetching payment stats:', error);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: error.message }));
    }
}

/**
 * Create a new payment record (webhook endpoint)
 */
async function createPayment(req, res) {
    try {
        const postData = await parsePostData(req);
        const data = typeof postData === 'string' ? JSON.parse(postData) : postData;

        // Use provided payment ID or generate new one
        const paymentId = data.paymentId || `pay_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

        const paymentData = {
            paymentId,
            discordServerName: data.serverName,
            discordUsername: data.username,
            planName: data.planName || 'Pro',
            planType: data.planType || 'Monthly',
            price: data.price || '$5',
            isTrial: data.isTrial || false,
            status: data.status || (data.isTrial ? 'trial' : 'pending'), // Use provided status or default to pending
            checkoutUrl: data.checkoutUrl || '',
            notes: data.notes || ''
        };

        // If trial, set trial end date (7 days from now)
        if (data.isTrial) {
            paymentData.trialEndsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        }

        const payment = new Payment(paymentData);
        await payment.save();

        const isPatreonSubmission =
            paymentData.status === 'patreon' ||
            String(paymentData.planName || '').toLowerCase() === 'patreon' ||
            String(paymentData.checkoutUrl || '').toLowerCase().includes('patreon.com');

        if (isPatreonSubmission) {
            notifyAdminForPatreonSubmission(payment);
        }

        console.log(`✅ Payment record created: ${paymentId} - ${data.username} - ${data.planName} (${data.planType}) - Status: ${paymentData.status}`);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            success: true,
            payment
        }));
    } catch (error) {
        console.error('Error creating payment:', error);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: error.message }));
    }
}

/**
 * Update payment status
 */
async function updatePaymentStatus(req, res) {
    try {
        const postData = await parsePostData(req);
        const data = typeof postData === 'string' ? JSON.parse(postData) : postData;

        const payment = await Payment.findOneAndUpdate(
            { paymentId: data.paymentId },
            { 
                status: data.status,
                notes: data.notes || payment?.notes || ''
            },
            { new: true }
        );

        if (!payment) {
            console.log(`❌ Payment not found: ${data.paymentId}`);
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Payment not found' }));
            return;
        }

        console.log(`✅ Payment updated: ${data.paymentId} - ${payment.discordUsername} - Status: ${data.status}`);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            success: true,
            payment
        }));
    } catch (error) {
        console.error('Error updating payment:', error);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: error.message }));
    }
}

/**
 * Delete a payment record
 */
async function deletePayment(req, res) {
    try {
        const urlParts = new URL(req.url, `http://${req.headers.host}`);
        const paymentId = urlParts.searchParams.get('paymentId');

        if (!paymentId) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Payment ID required' }));
            return;
        }

        const payment = await Payment.findOneAndDelete({ paymentId });

        if (!payment) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Payment not found' }));
            return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
            success: true,
            message: 'Payment deleted successfully'
        }));
    } catch (error) {
        console.error('Error deleting payment:', error);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: error.message }));
    }
}

/**
 * Create payment from parsed body data (for webhooks)
 */
async function createPaymentFromBody(data, res) {
    try {
        // Use provided payment ID or generate new one
        const paymentId = data.paymentId || `pay_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

        const paymentData = {
            paymentId,
            discordServerName: data.serverName,
            discordUsername: data.username,
            planName: data.planName || 'Pro',
            planType: data.planType || 'Monthly',
            price: data.price || '$5',
            isTrial: data.isTrial || false,
            status: data.status || (data.isTrial ? 'trial' : 'pending'),
            checkoutUrl: data.checkoutUrl || '',
            notes: data.notes || ''
        };

        // If trial, set trial end date (7 days from now)
        if (data.isTrial) {
            paymentData.trialEndsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        }

        const payment = new Payment(paymentData);
        await payment.save();

        const isPatreonSubmission =
            paymentData.status === 'patreon' ||
            String(paymentData.planName || '').toLowerCase() === 'patreon' ||
            String(paymentData.checkoutUrl || '').toLowerCase().includes('patreon.com');

        if (isPatreonSubmission) {
            notifyAdminForPatreonSubmission(payment);
        }

        console.log(`✅ Payment record created: ${paymentId} - ${data.username} - ${data.planName} (${data.planType}) - Status: ${paymentData.status}`);

        res.writeHead(200, { 
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({
            success: true,
            payment
        }));
    } catch (error) {
        console.error('Error creating payment:', error);
        res.writeHead(500, { 
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ success: false, error: error.message }));
    }
}

/**
 * Update payment status from parsed body data (for webhooks)
 */
async function updatePaymentStatusFromBody(data, res) {
    try {
        const payment = await Payment.findOneAndUpdate(
            { paymentId: data.paymentId },
            { 
                status: data.status,
                notes: data.notes || payment?.notes || ''
            },
            { new: true }
        );

        if (!payment) {
            console.log(`❌ Payment not found: ${data.paymentId}`);
            res.writeHead(404, { 
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*'
            });
            res.end(JSON.stringify({ success: false, error: 'Payment not found' }));
            return;
        }

        console.log(`✅ Payment updated: ${data.paymentId} - ${payment.discordUsername} - Status: ${data.status}`);

        res.writeHead(200, { 
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({
            success: true,
            payment
        }));
    } catch (error) {
        console.error('Error updating payment:', error);
        res.writeHead(500, { 
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
        });
        res.end(JSON.stringify({ success: false, error: error.message }));
    }
}

/**
 * Resolve the Gumroad self-service subscription management URL for a payment/subscriber.
 */
function resolveGumroadManageUrl(payment, subscriberId = null, data = null) {
    const subId = String(
        subscriberId || payment?.gumroadSubscriptionId || payment?.gumroadSubscriberId || data?.subscription_id || data?.subscripion_id || ''
    ).trim();
    const explicit = String(
        data?.subscription_manage_url ||
        data?.receipt_url ||
        payment?.gumroadManageUrl ||
        (subId ? `https://app.gumroad.com/subscriptions/${encodeURIComponent(subId)}/manage` : '')
    ).trim();
    return explicit || 'https://app.gumroad.com/library';
}

/**
 * Handle Gumroad Ping webhook events (sale, subscription_created, subscription_updated,
 * subscription_cancelled, cancellation, subscription_restarted, subscription_ended, refund, etc.)
 * and automate server premium.
 */
async function handleGumroadWebhook(data, res) {
    try {
        const expectedSellerId = process.env.GUMROAD_SELLER_ID;
        const expectedProductId = process.env.GUMROAD_PRODUCT_ID;

        if (expectedSellerId && data.seller_id !== expectedSellerId) {
            console.warn(`⚠️ [Gumroad Webhook] Rejected seller_id: "${data.seller_id || 'missing'}"`);
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Invalid or missing seller_id' }));
            return;
        }

        const incomingProductIds = [
            data.product_id,
            data.short_product_id,
            data.product_permalink
        ].map(v => String(v || '').trim()).filter(Boolean);

        const allowedProductIds = new Set(
            [expectedProductId].filter(Boolean)
        );
        if (allowedProductIds.has('yexfw') || allowedProductIds.has('RfZgwXYLMh5ylJcl_QrmNQ==')) {
            allowedProductIds.add('yexfw');
            allowedProductIds.add('RfZgwXYLMh5ylJcl_QrmNQ==');
            allowedProductIds.add('airtranslator');
        }

        if (expectedProductId && !incomingProductIds.some(id => allowedProductIds.has(id))) {
            console.warn(`⚠️ [Gumroad Webhook] Rejected product_id: "${data.product_id || 'missing'}" (short="${data.short_product_id || ''}", permalink="${data.product_permalink || ''}")`);
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Invalid or missing product_id' }));
            return;
        }

        const subscriptionId = String(data.subscription_id || data.subscripion_id || '').trim();
        const saleId = String(data.sale_id || '').trim();
        const isTestPing = String(data.test || '').toLowerCase() === 'true';

        if (isTestPing && !saleId) {
            console.log('ℹ️ [Gumroad Webhook] Test ping verified.');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, test: true }));
            return;
        }

        if (!subscriptionId && !saleId) {
            console.warn('⚠️ [Gumroad Webhook] Rejected payload missing both sale_id and subscription_id');
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: false, error: 'Missing sale_id or subscription_id' }));
            return;
        }

        const discordUserId = extractGumroadField(data, [
            'Discord User ID',
            'discord_user_id',
            'Discord ID',
            'userId',
            'user_id'
        ]);
        const serverIdCandidates = [
            extractGumroadField(data, ['Discord Server ID 1', 'Discord Server ID', 'discord_server_id', 'Server ID', 'serverId', 'server_id', 'guildId']),
            extractGumroadField(data, ['Discord Server ID 2 (Optional)', 'Discord Server ID 2', 'serverId2', 'server_id_2']),
            extractGumroadField(data, ['Discord Server ID 3 (Optional)', 'Discord Server ID 3', 'serverId3', 'server_id_3'])
        ];
        // Flatten any comma/space-separated IDs and deduplicate valid Discord snowflake IDs (max 3)
        let discordServerIds = [...new Set(
            serverIdCandidates
                .flatMap(val => String(val || '').split(/[\s,]+/))
                .map(id => id.trim())
                .filter(id => /^\d{17,20}$/.test(id))
        )].slice(0, 3);

        const resourceName = String(data.resource_name || 'sale').toLowerCase().trim();
        const isRefunded = String(data.refunded || '').toLowerCase() === 'true';
        const isDisputed = String(data.disputed || '').toLowerCase() === 'true';
        const isEnded = resourceName === 'subscription_ended' || isRefunded || isDisputed;
        const isCancelledPendingEnd = !isEnded && (
            resourceName === 'subscription_cancelled' ||
            resourceName === 'cancellation'
        );

        const { durationDays, planType } = resolveGumroadPlanDuration(data);
        const rawPriceCents = Number(data.price);
        const tierName = resolveGumroadTierName(data, rawPriceCents);
        const formattedPrice = Number.isFinite(rawPriceCents) && rawPriceCents > 0
            ? `$${(rawPriceCents / 100).toFixed(rawPriceCents % 100 === 0 ? 0 : 2)}`
            : (data.formatted_total_price || '$5');

        const paymentId = subscriptionId
            ? `gumroad_sub_${subscriptionId}`
            : `gumroad_sale_${saleId}`;

        // Idempotency / anti-replay check: prevent duplicate pings for the same saleId from stacking days
        const existingPayment = await Payment.findOne({ paymentId }).lean();
        const alreadyProcessedSale = Boolean(
            saleId &&
            !isEnded &&
            !isCancelledPendingEnd &&
            existingPayment &&
            (
                existingPayment.gumroadSaleId === saleId ||
                (Array.isArray(existingPayment.processedSaleIds) && existingPayment.processedSaleIds.includes(saleId))
            ) &&
            existingPayment.status === 'active'
        );

        if (alreadyProcessedSale) {
            console.log(`ℹ️ [Gumroad Webhook] Duplicate ping ignored for sale_id=${saleId} (paymentId=${paymentId})`);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ success: true, paymentId, deduplicated: true }));
            return;
        }

        // Preserve any additional servers added later via the dashboard (up to 3) across renewals/cancellations
        if (existingPayment?.discordServerId) {
            const existingSavedIds = String(existingPayment.discordServerId)
                .split(/[\s,]+/)
                .map(id => id.trim())
                .filter(id => /^\d{17,20}$/.test(id));
            discordServerIds = [...new Set([...discordServerIds, ...existingSavedIds])].slice(0, 3);
        }
        const discordServerId = discordServerIds.join(', ') || serverIdCandidates.find(Boolean) || '';

        const status = isEnded ? 'expired' : (isCancelledPendingEnd ? 'cancelled' : 'active');
        const manageUrl = resolveGumroadManageUrl(existingPayment, subscriptionId, data);
        const requestedCancelAt = data.user_requested_cancellation_at ? new Date(data.user_requested_cancellation_at) : null;
        const cancelledAt = isCancelledPendingEnd
            ? (requestedCancelAt && !Number.isNaN(requestedCancelAt.getTime()) ? requestedCancelAt : (existingPayment?.cancelledAt || new Date()))
            : (isEnded ? (existingPayment?.cancelledAt || null) : null);
        const notes = `Gumroad ${resourceName} | Email: ${data.email || 'N/A'} | UserID: ${discordUserId || 'N/A'} | ServerID: ${discordServerId || 'N/A'}`;

        const updateQuery = {
            $set: {
                paymentId,
                discordServerName: discordServerId || data.product_name || 'Unknown Server',
                discordUsername: discordUserId || data.full_name || data.email || 'Unknown User',
                discordUserId,
                discordServerId,
                gumroadSubscriptionId: subscriptionId,
                gumroadSaleId: saleId,
                gumroadManageUrl: manageUrl,
                cancelledAt,
                gumroadLastVerifiedAt: new Date(),
                durationDays,
                planName: 'Gumroad',
                tierName,
                planType,
                price: formattedPrice,
                isTrial: false,
                status,
                checkoutUrl: data.product_permalink ? `https://gumroad.com/l/${data.product_permalink}` : '',
                notes
            }
        };
        if (saleId && !isEnded && !isCancelledPendingEnd) {
            updateQuery.$addToSet = { processedSaleIds: saleId };
        }

        const payment = await Payment.findOneAndUpdate(
            { paymentId },
            updateQuery,
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        // Automate server premium activation / expiration for up to 3 servers
        if (discordServerIds.length > 0) {
            const ONE_DAY_MS = 24 * 60 * 60 * 1000;
            for (const targetServerId of discordServerIds) {
                const serverSettings = await monetizationService.getServerSettings(targetServerId);
                // Never let Gumroad automation modify/revoke servers tagged as 'manual' by an admin
                if (serverSettings.premiumSource === 'manual') {
                    console.log(`⏭️ [Gumroad] Skipping server ${targetServerId} (tagged manual)`);
                    continue;
                }
                if (isEnded) {
                    if (isRefunded || isDisputed) {
                        // Immediate revocation for refunds or disputes
                        serverSettings.isExempt = false;
                        serverSettings.exemptUntil = null;
                        serverSettings.isRestricted = true;
                        await monetizationService.updateServerSettings(targetServerId, serverSettings);
                        console.log(`⏰ [Gumroad] Immediately revoked premium for server ${targetServerId} (${isRefunded ? 'refunded' : 'disputed'})`);
                    } else {
                        await applyEndedGraceWindowToServer(targetServerId, serverSettings, resourceName);
                    }
                } else if (isCancelledPendingEnd) {
                    // Activate if the server hasn't been granted access yet (e.g., missed initial sale before cancel)
                    const parsedPeriodEnd = data.period_ends_at ? new Date(data.period_ends_at) : null;
                    const validPeriodEnd = parsedPeriodEnd && !Number.isNaN(parsedPeriodEnd.getTime()) && parsedPeriodEnd.getTime() > Date.now()
                        ? parsedPeriodEnd
                        : null;
                    if (!serverSettings.isExempt || !serverSettings.exemptUntil) {
                        serverSettings.isExempt = true;
                        serverSettings.isRestricted = false;
                        serverSettings.premiumSource = 'gumroad';
                        serverSettings.premiumPlanName = tierName;
                        serverSettings.premiumJoinedAt = serverSettings.premiumJoinedAt || (data.created_at ? new Date(data.created_at) : new Date());
                        serverSettings.exemptUntil = validPeriodEnd || new Date(Date.now() + durationDays * ONE_DAY_MS);
                        await monetizationService.updateServerSettings(targetServerId, serverSettings);
                        console.log(`✅ [Gumroad] Activated cancelled-pending-end premium for ${targetServerId} (until ${serverSettings.exemptUntil.toISOString()})`);
                    } else if (validPeriodEnd) {
                        serverSettings.exemptUntil = validPeriodEnd;
                        await monetizationService.updateServerSettings(targetServerId, serverSettings);
                    }
                } else {
                    // Initial purchase or automatic renewal: full plan days + 24h grace (without stacking extra grace days)
                    const currentExpiry = serverSettings.exemptUntil ? new Date(serverSettings.exemptUntil).getTime() : 0;
                    const baseDays = Math.max(1, durationDays - 1);
                    const newExpiryMs = currentExpiry > Date.now()
                        ? Math.max(Date.now() + durationDays * ONE_DAY_MS, currentExpiry + baseDays * ONE_DAY_MS)
                        : Date.now() + durationDays * ONE_DAY_MS;
                    serverSettings.isExempt = true;
                    serverSettings.isRestricted = false;
                    serverSettings.premiumSource = 'gumroad';
                    serverSettings.premiumPlanName = tierName;
                    serverSettings.premiumJoinedAt = serverSettings.premiumJoinedAt || (data.created_at ? new Date(data.created_at) : new Date());
                    serverSettings.exemptUntil = new Date(newExpiryMs);
                    await monetizationService.updateServerSettings(targetServerId, serverSettings);
                    console.log(`✅ [Gumroad] Enabled/renewed premium for server ${targetServerId} (until ${serverSettings.exemptUntil.toISOString()})`);
                }
            }

            // Notify user via Discord DM if User ID is available and subscription was activated/renewed
            if (!isEnded && !isCancelledPendingEnd && discordUserId && /^\d{17,20}$/.test(discordUserId) && global.discordClient) {
                global.discordClient.users.fetch(discordUserId).then((user) => {
                    if (!user) return;
                    const serverList = discordServerIds.map(id => `\`${id}\``).join(', ');
                    user.send(
                        `✅ **Air Translator Premium Activated!**\n` +
                        `Your Gumroad subscription is active for server(s): ${serverList} (${planType}, ${durationDays} days).\n` +
                        `Thank you for supporting Air Translator!`
                    ).catch(() => {});
                }).catch(() => {});
            }
        } else {
            console.warn(`⚠️ [Gumroad] Missing or invalid Discord Server ID ("${discordServerId}"). Payment recorded for manual/user lookup.`);
        }

        notifyAdminForGumroadEvent(payment, resourceName);

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, paymentId, status }));
    } catch (error) {
        console.error('❌ [Gumroad Webhook] Error processing ping:', error);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: error.message }));
    }
}

const DEFAULT_AIR_TRANSLATOR_PRODUCT_ID = 'RfZgwXYLMh5ylJcl_QrmNQ==';
const DEFAULT_GUMROAD_WEBHOOK_URL = 'https://airtranslator-server.duckdns.org/webhook/gumroad';
const GUMROAD_WEBHOOK_EVENTS = [
    'sale',
    'refund',
    'dispute',
    'dispute_won',
    'cancellation',
    'subscription_updated',
    'subscription_ended',
    'subscription_restarted'
];

function resolveAirTranslatorApiProductId() {
    const configured = String(process.env.GUMROAD_PRODUCT_ID || '').trim();
    return configured.length >= 16 ? configured : DEFAULT_AIR_TRANSLATOR_PRODUCT_ID;
}

function parseGumroadServerIdList(rawServerId) {
    return [...new Set(
        String(rawServerId || '')
            .split(/[\s,]+/)
            .map(id => id.trim())
            .filter(id => /^\d{17,20}$/.test(id))
    )].slice(0, 3);
}

/**
 * Parse Gumroad subscriber payload cleanly.
 * Note: Gumroad sets `user_requested_cancellation_at` to when Cancel was clicked,
 * and `cancelled_at` to the future billing cycle end date for `pending_cancellation`.
 */
function parseGumroadSubscriberState(sub) {
    const rawStatus = String(sub?.status || '').trim().toLowerCase();
    const userCancelledAt = sub?.user_requested_cancellation_at || null;
    const endedAtRaw = sub?.ended_at || null;
    const periodEndsAtRaw = endedAtRaw || sub?.cancelled_at || null;

    const isEnded = rawStatus === 'ended' || rawStatus === 'failed_payment' || Boolean(endedAtRaw);
    const isCancelled = !isEnded && (
        rawStatus === 'cancelled' ||
        rawStatus === 'canceled' ||
        rawStatus === 'pending_cancellation' ||
        Boolean(userCancelledAt) ||
        Boolean(sub?.cancelled_at)
    );
    const isAlive = rawStatus === 'alive' && !isCancelled && !isEnded;

    const cancelledAt = isCancelled
        ? (userCancelledAt || sub?.cancelled_at || null)
        : (isEnded ? (userCancelledAt || null) : null);

    const parsedPeriodEnd = periodEndsAtRaw ? new Date(periodEndsAtRaw) : null;
    const periodEndsAt = parsedPeriodEnd && !Number.isNaN(parsedPeriodEnd.getTime()) ? parsedPeriodEnd : null;
    const expectedDbStatus = isEnded ? 'expired' : (isCancelled ? 'cancelled' : 'active');

    return {
        rawStatus,
        expectedDbStatus,
        isEnded,
        isCancelled,
        isAlive,
        cancelledAt,
        periodEndsAt
    };
}

/**
 * Enforce the uniform 24-hour grace window when a Gumroad subscription ends or payment declines.
 */
async function applyEndedGraceWindowToServer(targetServerId, existingSettings = null, reason = 'subscription_ended') {
    const serverSettings = existingSettings || await monetizationService.getServerSettings(targetServerId);
    if (serverSettings.premiumSource === 'manual') return;

    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    const graceCutoff = Date.now() + ONE_DAY_MS;
    const currentExpiry = serverSettings.exemptUntil ? new Date(serverSettings.exemptUntil).getTime() : 0;

    if (currentExpiry <= Date.now()) {
        serverSettings.isExempt = false;
        serverSettings.exemptUntil = null;
        serverSettings.isRestricted = true;
        console.log(`⏰ [Gumroad] Downgraded server ${targetServerId} to Free after expiry (${reason})`);
    } else {
        serverSettings.exemptUntil = new Date(Math.min(currentExpiry, graceCutoff));
        console.log(`⏳ [Gumroad] Subscription ended for ${targetServerId}; 24h grace active until ${serverSettings.exemptUntil.toISOString()}`);
    }
    await monetizationService.updateServerSettings(targetServerId, serverSettings);
}

/**
 * Apply an already-fetched Gumroad subscriber object to an existing Payment record and linked servers.
 */
async function applySubscriberStateToPayment(payment, sub) {
    const state = parseGumroadSubscriberState(sub);
    const subscriptionId = String(sub.id || payment.gumroadSubscriptionId || '').trim();
    const serverIds = parseGumroadServerIdList(payment.discordServerId);

    let changed = false;
    if (state.isEnded && payment.status !== 'expired') {
        payment.status = 'expired';
        if (state.cancelledAt && !payment.cancelledAt) {
            payment.cancelledAt = new Date(state.cancelledAt);
        }
        changed = true;
        for (const targetServerId of serverIds) {
            await applyEndedGraceWindowToServer(targetServerId, null, state.rawStatus || 'ended');
        }
    } else if (state.isCancelled && payment.status !== 'cancelled') {
        payment.status = 'cancelled';
        payment.cancelledAt = state.cancelledAt ? new Date(state.cancelledAt) : (payment.cancelledAt || new Date());
        changed = true;

        if (state.periodEndsAt && state.periodEndsAt.getTime() > Date.now()) {
            for (const targetServerId of serverIds) {
                const serverSettings = await monetizationService.getServerSettings(targetServerId);
                if (serverSettings.premiumSource === 'manual') continue;
                serverSettings.isExempt = true;
                serverSettings.isRestricted = false;
                serverSettings.premiumSource = 'gumroad';
                serverSettings.exemptUntil = state.periodEndsAt;
                await monetizationService.updateServerSettings(targetServerId, serverSettings);
            }
        }
    } else if (state.isAlive && payment.status !== 'active') {
        payment.status = 'active';
        payment.cancelledAt = null;
        changed = true;
    }

    // Catch missed renewal sales if Gumroad has a newer purchase_id
    if (state.isAlive && Array.isArray(sub.purchase_ids) && sub.purchase_ids.length > 0) {
        const latestSaleId = String(sub.purchase_ids[sub.purchase_ids.length - 1] || '').trim();
        const alreadyKnown =
            latestSaleId === payment.gumroadSaleId ||
            (Array.isArray(payment.processedSaleIds) && payment.processedSaleIds.includes(latestSaleId));
        if (latestSaleId && !alreadyKnown) {
            const durationDays = payment.durationDays || 31;
            const ONE_DAY_MS = 24 * 60 * 60 * 1000;
            for (const targetServerId of serverIds) {
                const serverSettings = await monetizationService.getServerSettings(targetServerId);
                if (serverSettings.premiumSource === 'manual') continue;
                const currentExpiry = serverSettings.exemptUntil ? new Date(serverSettings.exemptUntil).getTime() : 0;
                const baseDays = Math.max(1, durationDays - 1);
                const newExpiryMs = currentExpiry > Date.now()
                    ? Math.max(Date.now() + durationDays * ONE_DAY_MS, currentExpiry + baseDays * ONE_DAY_MS)
                    : Date.now() + durationDays * ONE_DAY_MS;
                serverSettings.isExempt = true;
                serverSettings.isRestricted = false;
                serverSettings.premiumSource = 'gumroad';
                serverSettings.exemptUntil = new Date(newExpiryMs);
                await monetizationService.updateServerSettings(targetServerId, serverSettings);
            }
            payment.gumroadSaleId = latestSaleId;
            payment.processedSaleIds = [...new Set([...(payment.processedSaleIds || []), latestSaleId])];
            changed = true;
        }
    }

    if (!payment.gumroadManageUrl) {
        payment.gumroadManageUrl = resolveGumroadManageUrl(payment, subscriptionId);
        changed = true;
    }

    payment.gumroadLastVerifiedAt = new Date();
    if (changed) {
        await payment.save();
    } else {
        await payment.updateOne({ $set: { gumroadLastVerifiedAt: payment.gumroadLastVerifiedAt } });
    }

    return { payment, state };
}

/**
 * Sync a single Gumroad Payment record against Gumroad API v2 (when GUMROAD_ACCESS_TOKEN is set).
 */
async function syncGumroadPaymentWithApi(payment) {
    const accessToken = String(process.env.GUMROAD_ACCESS_TOKEN || '').trim();
    const subscriptionId = String(payment?.gumroadSubscriptionId || '').trim();
    if (!accessToken || !subscriptionId || !payment) {
        return { payment, state: null };
    }

    try {
        const axios = require('axios');
        const resp = await axios.get(
            `https://api.gumroad.com/v2/subscribers/${encodeURIComponent(subscriptionId)}`,
            {
                headers: { Authorization: `Bearer ${accessToken}` },
                timeout: 6000
            }
        );
        const sub = resp?.data?.subscriber;
        if (!sub) return { payment, state: null };
        return await applySubscriberStateToPayment(payment, sub);
    } catch (err) {
        console.warn('[Gumroad Sync] Subscriber sync warning:', err?.response?.status || err?.message || err);
        return { payment, state: null };
    }
}

/**
 * Primary Gumroad reconciliation scoped strictly to Air Translator (RfZgwXYLMh5ylJcl_QrmNQ==).
 * Used once at bot startup (to catch purchases/cancellations while offline), on 6-hour cron,
 * and on-demand when a user opens/syncs the Premium dashboard.
 */
async function reconcileAirTranslatorFromGumroad({ targetUserId = '', targetServerId = '' } = {}) {
    const accessToken = String(process.env.GUMROAD_ACCESS_TOKEN || '').trim();
    if (!accessToken) {
        return { skipped: true, reason: 'GUMROAD_ACCESS_TOKEN not configured', syncedCount: 0, activatedCount: 0 };
    }

    try {
        const axios = require('axios');
        const apiProductId = resolveAirTranslatorApiProductId();
        const resp = await axios.get(
            `https://api.gumroad.com/v2/products/${encodeURIComponent(apiProductId)}/subscribers`,
            {
                headers: { Authorization: `Bearer ${accessToken}` },
                timeout: 8000
            }
        );
        const rawSubscribers = Array.isArray(resp?.data?.subscribers) ? resp.data.subscribers : [];
        // Process oldest-to-newest so the newest Gumroad subscription always ends up with the latest updatedAt.
        const subscribers = [...rawSubscribers].reverse();
        let syncedCount = 0;
        let activatedCount = 0;

        for (const sub of subscribers) {
            if (!sub?.id) continue;
            const subscriptionId = String(sub.id).trim();
            const paymentId = `gumroad_sub_${subscriptionId}`;
            const state = parseGumroadSubscriberState(sub);
            const purchaseIds = Array.isArray(sub.purchase_ids) ? sub.purchase_ids : [];
            const latestSaleId = purchaseIds.length ? String(purchaseIds[purchaseIds.length - 1]).trim() : '';

            const existingPayment = await Payment.findOne({ paymentId });
            if (existingPayment) {
                const saleAlreadyRecorded = !latestSaleId ||
                    existingPayment.gumroadSaleId === latestSaleId ||
                    (Array.isArray(existingPayment.processedSaleIds) && existingPayment.processedSaleIds.includes(latestSaleId));
                if (existingPayment.status === state.expectedDbStatus && saleAlreadyRecorded) {
                    continue;
                }
                await applySubscriberStateToPayment(existingPayment, sub);
                syncedCount += 1;
                continue;
            }

            // Missing from local DB (e.g., bought while bot was turned off or webhook missed)
            if (state.isEnded || !latestSaleId) continue;

            const saleResp = await axios.get(
                `https://api.gumroad.com/v2/sales/${encodeURIComponent(latestSaleId)}`,
                {
                    headers: { Authorization: `Bearer ${accessToken}` },
                    timeout: 7000
                }
            );
            const sale = saleResp?.data?.sale;
            if (!sale || sale.refunded || sale.disputed) continue;

            const syntheticData = {
                seller_id: process.env.GUMROAD_SELLER_ID || sale.seller_id || '',
                product_id: sale.product_id || apiProductId,
                short_product_id: sale.short_product_id || '',
                product_permalink: sale.product_permalink || '',
                product_name: sale.product_name || 'Air Translator',
                sale_id: sale.id || latestSaleId,
                subscription_id: subscriptionId,
                price: sale.price,
                formatted_total_price: sale.formatted_total_price || '',
                recurrence: sub.recurrence || sale.subscription_duration || sale.recurrence || '',
                variants: sale.variants_and_quantity || (sale.variants ? JSON.stringify(sale.variants) : ''),
                email: sale.email || sub.email || '',
                full_name: sale.full_name || '',
                custom_fields: sale.custom_fields || {},
                url_params: sale.url_params || {},
                created_at: sub.created_at || sale.created_at || null,
                user_requested_cancellation_at: sub.user_requested_cancellation_at || null,
                period_ends_at: state.periodEndsAt ? state.periodEndsAt.toISOString() : null,
                subscription_manage_url: `https://app.gumroad.com/subscriptions/${encodeURIComponent(subscriptionId)}/manage`,
                resource_name: state.isCancelled ? 'subscription_cancelled' : 'sale'
            };

            let statusCode = 200;
            const captureRes = {
                writeHead(code) { statusCode = code; },
                end() {}
            };
            await handleGumroadWebhook(syntheticData, captureRes);
            if (statusCode === 200) {
                activatedCount += 1;
                syncedCount += 1;
            }
        }

        const matchedPayment = (targetUserId || targetServerId)
            ? await Payment.findOne({
                planName: 'Gumroad',
                status: { $in: ['active', 'cancelled'] },
                $or: [
                    ...(targetUserId ? [{ discordUserId: String(targetUserId) }] : []),
                    ...(targetServerId && /^\d{17,20}$/.test(String(targetServerId))
                        ? [{ discordServerId: { $regex: `(^|[\\s,])${String(targetServerId)}([\\s,]|$)` } }]
                        : [])
                ]
            }).sort({ updatedAt: -1 })
            : null;

        return { skipped: false, syncedCount, activatedCount, matchedPayment };
    } catch (err) {
        console.warn('[Gumroad Reconcile] Product subscribers sync warning:', err?.response?.status || err?.message || err);
        return { skipped: false, error: err?.message || 'sync_failed', syncedCount: 0, activatedCount: 0 };
    }
}

/**
 * Idempotently register app-scoped Gumroad resource_subscriptions webhooks for Air Translator
 * without modifying the account's global Ping URL.
 */
async function ensureGumroadResourceSubscriptions() {
    const accessToken = String(process.env.GUMROAD_ACCESS_TOKEN || '').trim();
    if (!accessToken) {
        return { skipped: true, reason: 'GUMROAD_ACCESS_TOKEN not configured' };
    }

    const postUrl = String(process.env.GUMROAD_WEBHOOK_URL || DEFAULT_GUMROAD_WEBHOOK_URL).trim();
    const axios = require('axios');
    let registered = 0;
    let alreadyActive = 0;

    for (const resourceName of GUMROAD_WEBHOOK_EVENTS) {
        try {
            const listResp = await axios.get('https://api.gumroad.com/v2/resource_subscriptions', {
                headers: { Authorization: `Bearer ${accessToken}` },
                params: { resource_name: resourceName },
                timeout: 6000
            });
            const existing = Array.isArray(listResp?.data?.resource_subscriptions)
                ? listResp.data.resource_subscriptions
                : [];
            if (existing.some(item => item.post_url === postUrl)) {
                alreadyActive += 1;
                continue;
            }

            await axios.put(
                'https://api.gumroad.com/v2/resource_subscriptions',
                new URLSearchParams({ resource_name: resourceName, post_url: postUrl }).toString(),
                {
                    headers: {
                        Authorization: `Bearer ${accessToken}`,
                        'Content-Type': 'application/x-www-form-urlencoded'
                    },
                    timeout: 6000
                }
            );
            registered += 1;
        } catch (err) {
            console.warn(`[Gumroad Webhook Setup] Failed for ${resourceName}:`, err?.response?.status || err?.message || err);
        }
    }

    return { skipped: false, postUrl, registered, alreadyActive };
}

/**
 * Periodic reconciliation pass across Air Translator Gumroad subscribers.
 */
async function runGumroadSyncPass() {
    return reconcileAirTranslatorFromGumroad();
}

module.exports = {
    getPayments,
    getPaymentStats,
    createPayment,
    updatePaymentStatus,
    deletePayment,
    createPaymentFromBody,
    updatePaymentStatusFromBody,
    handleGumroadWebhook,
    resolveGumroadManageUrl,
    parseGumroadSubscriberState,
    syncGumroadPaymentWithApi,
    reconcileAirTranslatorFromGumroad,
    ensureGumroadResourceSubscriptions,
    runGumroadSyncPass,
    parsePostData
};
