const { loadJson } = require("../utils/jsonConfig");
const config = loadJson("config/config.json", {});
const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelType,
    PermissionsBitField
} = require("discord.js");
const func = require("../utils/functions.js");
const logger = require("../utils/logger");
const { createDB } = require('../utils/mysql');
const db = createDB();
const lang = loadJson("content/handler/lang.json", {});
const bots = require("../utils/clients");

// Track users who are in the ticket selection process
const usersSelectingTicket = new Set();

// Cache for webhooks to avoid repeated creation attempts
const webhookCache = new Map();

// Helper function to clean up invalid webhooks from cache
function clearWebhookCache(channelId) {
    webhookCache.delete(channelId);
    console.log(`Cleared webhook cache for channel ${channelId}`);
}

// Helper function to validate webhook before use
async function validateWebhook(webhook, channel) {
    try {
        // Try to fetch the webhook to see if it's still valid
        await webhook.fetch();
        return true;
    } catch (error) {
        console.log(`Webhook validation failed for channel ${channel.id}, clearing cache`);
        clearWebhookCache(channel.id);
        return false;
    }
}

// Helper function to get file extension from attachment (checks name first, then URL as fallback)
function getFileExtension(attachment) {
    // First try to get extension from attachment name (most reliable)
    if (attachment.name) {
        const nameMatch = attachment.name.match(/\.([^.]+)$/i);
        if (nameMatch) {
            return nameMatch[1].toLowerCase();
        }
    }
    // Fallback to checking URL (for backwards compatibility)
    if (attachment.url || attachment.attachment) {
        const url = (attachment.url || attachment.attachment).split('?')[0];
        const urlMatch = url.match(/\.([^.]+)$/i);
        if (urlMatch) {
            return urlMatch[1].toLowerCase();
        }
    }
    return null;
}

// Helper function to check if attachment extension is allowed
function isExtensionAllowed(attachment, allowedExtensions) {
    const ext = getFileExtension(attachment);
    if (!ext) return false;
    return allowedExtensions.some(allowedExt => allowedExt.toLowerCase() === ext);
}

async function notifyDeliveryIssue(channel, details) {
    try {
        if (!channel) return;
        await channel.send(`⚠️ ${details}`).catch(() => {});
    } catch (_) {}
}

// Log every message (DMs and guild) into MySQL for transcript building
async function logMessageToDB(message) {
    try {
        if (!message || !db || typeof db.query !== 'function') return;
        // Basic identity / location fields
        const messageId = String(message.id || '');
        if (!messageId) return;
        const channelId = String(message.channelId || (message.channel && message.channel.id) || '');
        if (!channelId) return;
        const channelName = message.channel && typeof message.channel.name === 'string'
            ? message.channel.name
            : null;
        const guildId = message.guildId || (message.guild && message.guild.id) || null;
        const author = message.author || {};
        const authorId = author.id ? String(author.id) : null;
        if (!authorId) return;
        const authorTag = typeof author.tag === 'string'
            ? author.tag
            : (author.username ? `${author.username}#${author.discriminator || '0000'}` : null);
        const authorUsername = author.username || null;
        const authorIsBot = !!author.bot;
        const createdAt = Number.isFinite(message.createdTimestamp)
            ? Math.floor(message.createdTimestamp / 1000)
            : Math.floor(Date.now() / 1000);
        const content = typeof message.content === 'string' ? message.content : '';
        const pinned = !!message.pinned;
        const type = typeof message.type === 'number' ? message.type : null;
        const webhookId = message.webhookId || null;

        // Trimmed embed/attachment payloads used by transcript rendering
        let embeds = [];
        try {
            if (Array.isArray(message.embeds)) {
                embeds = message.embeds.map(e => ({
                    title: e.title || '',
                    description: e.description || '',
                    fields: Array.isArray(e.fields)
                        ? e.fields.map(f => ({
                              name: f.name || '',
                              value: f.value || ''
                          }))
                        : []
                }));
            }
        } catch (_) {}

        let attachments = [];
        try {
            if (message.attachments && message.attachments.size) {
                attachments = Array.from(message.attachments.values()).map(a => ({
                    url: a.url || null,
                    name: a.name || null,
                    contentType: a.contentType || null,
                    size: typeof a.size === 'number' ? a.size : null
                }));
            }
        } catch (_) {}

        await db.query(
            `INSERT INTO ticket_messages (
                message_id, channel_id, channel_name, guild_id,
                author_id, author_tag, author_username, author_is_bot,
                created_at, content, pinned, type, webhook_id, embeds, attachments
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                channel_name   = VALUES(channel_name),
                guild_id       = VALUES(guild_id),
                author_tag     = VALUES(author_tag),
                author_username= VALUES(author_username),
                author_is_bot  = VALUES(author_is_bot),
                content        = VALUES(content),
                pinned         = VALUES(pinned),
                type           = VALUES(type),
                webhook_id     = VALUES(webhook_id),
                embeds         = VALUES(embeds),
                attachments    = VALUES(attachments)`,
            [
                messageId,
                channelId,
                channelName,
                guildId,
                authorId,
                authorTag,
                authorUsername,
                authorIsBot ? 1 : 0,
                createdAt,
                content,
                pinned ? 1 : 0,
                type,
                webhookId,
                JSON.stringify(embeds),
                JSON.stringify(attachments)
            ]
        );
    } catch (err) {
        // Logging failures must never break ticket flow; surface via handle_errors when possible
        try {
            func.handle_errors(err, message.client || null, 'messageCreate.js', 'Failed to log message to ticket_messages');
        } catch (_) {}
    }
}

module.exports = async function (client, message) {
    try {
        const isDM = message.channel.type === ChannelType.DM;
        if (isDM && client.botRole === 'staff') return;
        if (!isDM && client.botRole === 'public') return;

        // Always attempt to log the message first (including bot messages)
        await logMessageToDB(message);

        // Ignore messages from users who are in the selection process
        if (usersSelectingTicket.has(message.author.id)) return;

        if (message.author.bot || client.blocked_users.has(message.author.id)) return;
        if (message.channel.type === ChannelType.DM) {
            const guild = bots.staffGuild(client);
            if (!guild) return;

            // Fast-path: find user's ticket channels by topic
            const topicChannels = guild.channels.cache.filter(ch => ch.type === ChannelType.GuildText && ch.topic === message.author.id);
            const activeTickets = [];

            // Cross-reference with database so only open tickets are counted
            let openTicketIds = null;
            if (topicChannels.size > 0 && typeof db.query === 'function') {
                try {
                    const [rows] = await db.query(
                        `SELECT ticket_id FROM tickets
                         WHERE user_id = ?
                         AND (close_time IS NULL AND close_type IS NULL AND transcript_url IS NULL)`,
                        [String(message.author.id)]
                    );
                    openTicketIds = new Set(rows.map(row => String(row.ticket_id)));
                } catch (dbError) {
                    func.handle_errors(dbError, client, `messageCreate.js`, `Error checking open tickets in database, falling back to channel list`);
                    openTicketIds = null; // fall back to original behavior
                }
            }

            // Build ticket items from channel name (avoid fetching pins)
            for (const ch of topicChannels.values()) {
                const name = ch.name || '';
                const parts = name.split('-');
                const ticketNumber = parts.length > 1 ? parts[parts.length - 1] : 'unknown';
                const typeGuess = parts.length > 1 ? parts.slice(0, parts.length - 1).join('-') : 'ticket';

                let includeChannel = true;
                if (openTicketIds instanceof Set) {
                    if (openTicketIds.size === 0) {
                        includeChannel = false;
                    } else {
                        const ticketId = parts.length > 0 ? parts[parts.length - 1] : null;
                        if (!ticketId || !openTicketIds.has(String(ticketId))) {
                            includeChannel = false;
                        }
                    }
                }

// Synthetic logger for staff -> user DMs so they appear in transcripts
async function logStaffDMForTranscript(ticketChannel, staffUser, rawContent) {
    try {
        if (!ticketChannel || !staffUser || !db || typeof db.query !== 'function') return;
        const messageId = String(Date.now()) + String(Math.floor(Math.random() * 1000));
        const channelId = String(ticketChannel.id || '');
        if (!channelId) return;
        const channelName = typeof ticketChannel.name === 'string' ? ticketChannel.name : null;
        const guildId = ticketChannel.guildId || (ticketChannel.guild && ticketChannel.guild.id) || null;
        const authorId = String(staffUser.id || '');
        const authorTag = staffUser.tag || (staffUser.username ? `${staffUser.username}#${staffUser.discriminator || '0000'}` : null);
        const authorUsername = staffUser.username || null;
        const authorIsBot = !!staffUser.bot;
        const createdAt = Math.floor(Date.now() / 1000);
        const content = typeof rawContent === 'string' ? rawContent : (rawContent != null ? String(rawContent) : '');
        const pinned = 0;
        const type = null;
        const webhookId = null;

        await db.query(
            `INSERT INTO ticket_messages (
                message_id, channel_id, channel_name, guild_id,
                author_id, author_tag, author_username, author_is_bot,
                created_at, content, pinned, type, webhook_id, embeds, attachments
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                messageId,
                channelId,
                channelName,
                guildId,
                authorId,
                authorTag,
                authorUsername,
                authorIsBot ? 1 : 0,
                createdAt,
                content,
                pinned,
                type,
                webhookId,
                JSON.stringify([]),
                JSON.stringify([])
            ]
        );
    } catch (err) {
        try {
            func.handle_errors(err, ticketChannel?.client || null, 'messageCreate.js', 'Failed to log staff DM to ticket_messages');
        } catch (_) {}
    }
}

                if (!includeChannel) {
                    continue;
                }

                activeTickets.push({ channel: ch, type: 'regular', ticketInfo: { title: `${typeGuess} #${ticketNumber}` } });
            }

            // Application communication channels via index
            try {
                const appIds = (await db.get(`AppMap.userToChannels.${message.author.id}`)) || [];
                for (const channelId of appIds) {
                    const ch = guild.channels.cache.get(channelId);
                    if (ch) {
                        activeTickets.push({ channel: ch, type: 'application', ticketInfo: { title: `application #n/a` } });
                    }
                }
            } catch (err) {
                console.error('Error loading application channel index:', err);
            }

            if (activeTickets.length === 0) {
            const ticketCountEmbed = new EmbedBuilder()
                    .setTitle(lang.active_tickets["player-active-title"] != "" ? lang.active_tickets["player-active-title"].replace(`{{COUNT}}`, "0") : `You currently have 0 ticket(s) being looked at by the team.`)
                    .setDescription(lang.active_tickets["player-active-description"] != "" ? lang.active_tickets["player-active-description"].replace(`{{TICKETCHANNEL}}`, `<#${client.config.channel_ids.post_embed_channel_id}>`) : `If you would like to open a ticket, please head to <#${client.config.channel_ids.post_embed_channel_id}>.\n`)
                    .setColor(client.config.bot_settings.main_color)
                    .setFooter({text: client.user.username, iconURL: client.user.displayAvatarURL()});

                await message.channel.send({embeds: [ticketCountEmbed]});
                return;
            }

            if (isSelfCloseCommand(message.content)) {
                await handleSelfCloseRequest(message, activeTickets, client);
                return;
            }

            if (activeTickets.length === 1) {
                await processTicketMessage(message, activeTickets[0].channel, client);
                return;
            }

            // Multiple tickets: selection
            const selectionEmbed = new EmbedBuilder()
                .setTitle("Multiple Active Tickets")
                .setDescription("Please select which ticket you want to send your message to by replying with the corresponding number:")
                .setColor(client.config.bot_settings.main_color);

            let ticketList = "";
            activeTickets.forEach((t, idx) => {
                const name = t.channel.name || 'ticket-unknown';
                const parts = name.split('-');
                const num = parts.length > 1 ? parts[parts.length - 1] : 'unknown';
                const typeGuess = parts.length > 1 ? parts.slice(0, parts.length - 1).join('-') : 'ticket';
                ticketList += `${idx + 1}) ${typeGuess} #${num}\n`;
            });
            selectionEmbed.addFields({ name: "Your Active Tickets", value: ticketList });

            const selectionMessage = await message.channel.send({embeds: [selectionEmbed]});
            usersSelectingTicket.add(message.author.id);
            const filter = m => m.author.id === message.author.id && /^[1-9][0-9]*$/.test(m.content) && parseInt(m.content) <= activeTickets.length;
            try {
                const collected = await message.channel.awaitMessages({ filter, max: 1, time: 30000, errors: ['time'] });
                const selected = activeTickets[parseInt(collected.first().content) - 1];
                if (selected) {
                    await selectionMessage.delete().catch(() => {});
                    await processTicketMessage(message, selected.channel, client);
                } else {
                    await message.channel.send("Invalid selection. Please try again.").catch(() => {});
                }
            } catch (err) {
                await selectionMessage.delete().catch(() => {});
                await message.channel.send("No valid selection made. Please try sending your message again.");
            } finally {
                usersSelectingTicket.delete(message.author.id);
            }
        } else {
            const staffGuild = bots.staffGuild(client);
            if (!staffGuild || message.guild.id !== staffGuild.id) return;

            // Only relay messages sent in the main ticket channel.
            // Staff thread (e.g. staff-chat-1234) is private and must NEVER DM the user.
            if (typeof message.channel.isThread === 'function' && message.channel.isThread()) {
                return;
            }

            // Ignore non-ticket staff channels early.
            let userId = message.channel.topic;
            const hasTopicUser = !!(userId && /^\d{17,19}$/.test(userId));
            let isTicketChannel = hasTopicUser;

            if (!isTicketChannel) {
                try {
                    if (typeof db.query === 'function') {
                        const [rows] = await db.query(
                            'SELECT user_id FROM tickets WHERE channel_id = ? ORDER BY id DESC LIMIT 1',
                            [String(message.channel.id)]
                        );
                        if (rows && rows[0] && rows[0].user_id) {
                            userId = String(rows[0].user_id);
                            isTicketChannel = true;
                        }
                    }
                } catch (e) {
                    func.handle_errors(e, client, 'messageCreate.js', 'Failed to resolve ticket user from DB');
                }
            }

            if (!isTicketChannel) {
                return;
            }

            try {
                if (typeof db.recordStaffTicketActivity === 'function' && message.author && !message.author.bot) {
                    await db.recordStaffTicketActivity({
                        channelId: message.channel.id,
                        ticketId: func.parseTicketNumberFromChannelName(message.channel.name),
                        openerId: userId,
                        staffId: message.author.id,
                        staffName: message.author.username || message.author.globalName || null,
                        at: message.createdTimestamp || Date.now()
                    });
                }
            } catch (_) {}

            try {
                logger.event('StaffTicketMessage.raw', {
                    guildId: message.guild.id,
                    channelId: message.channel.id,
                    channelName: message.channel.name,
                    topic: message.channel.topic,
                    content: message.content
                });
            } catch (_) {}

            if (!userId || !/^\d{17,19}$/.test(userId)) {
                try {
                    logger.event('StaffTicketMessage.skipNoUser', {
                        guildId: message.guild.id,
                        channelId: message.channel.id,
                        channelName: message.channel.name
                    });
                } catch (_) {}
                await notifyDeliveryIssue(
                    message.channel,
                    `Could not deliver this message to the ticket owner because the owner ID could not be resolved for this channel.`
                );
                return;
            }

            const user = await bots.fetchDmUser(client, userId);
            if (!user) {
                await notifyDeliveryIssue(
                    message.channel,
                    `Could not deliver this message because I could not resolve <@${userId}> as a valid user.`
                );
                return message.reply("Could not find the user to send the message to.");
            }

            const staffMember = await func.resolveMessageMember(message, { force: true });
            
            const prefix = client.config.bot_settings.prefix;
            const handlerRaw = require("../content/handler/options.json");
            const handlerKeys = Object.keys(handlerRaw.options);
            let ticketType = null;
            for (let TicketType of handlerKeys) {
                const found = Object.keys(handlerRaw.options).find(x => x.toLowerCase() == TicketType.toLowerCase());
                let typeFile = require(`../content/questions/${handlerRaw.options[found].question_file}`);
                if (typeFile["ticket-category"] === message.channel.parentId) {
                    ticketType = typeFile;
                    break;
                }
            }

            const shouldForwardToUser = await func.shouldRelayStaffToTicketOwner(
                client,
                message.channel,
                userId,
                ticketType
            );

            try {
                    logger.event('StaffTicketMessage', {
                        guildId: message.guild.id,
                        channelId: message.channel.id,
                        channelName: message.channel.name,
                        userId,
                        staffId: message.author.id,
                        ticketInternal: !!(ticketType && ticketType.internal),
                        shouldForwardToUser,
                        hasAttachments: !!(message.attachments && message.attachments.size > 0),
                        content: message.content
                    });
            } catch (_) {}

            // Access roles are now added when the staff thread is created, not when staff type in the main channel
            
            // Claim enforcement: if enabled and ticket claimed by someone else, block
            try {
                if (client.config?.claims?.enabled && client.config?.claims?.restrict_to_claimer) {
                    const claim = (client.claims && client.claims.get(message.channel.id)) || await db.get(`Claims.${message.channel.id}`);
                    if (claim && claim.userId && claim.userId !== message.author.id) {
                        const bypassRoles = new Set(client.config?.claims?.role_bypass_ids || []);
                        const hasBypass = func.memberHasAnyRole(staffMember, [...bypassRoles]);
                        if (!hasBypass) {
                            await message.reply(`This ticket is claimed by <@${claim.userId}>.`).catch(() => {});
                            return;
                        }
                    }
                }
            } catch (_) {}

            // Prepare mapping container for staff->user forwards (used when we relay to user via DM)
            const staffForward = { userId: user.id, dmChannelId: null, filesMessageId: null, textMessageIds: [] };

            // Handle staff -> user attachments (send inline, no extra notices). Skip only when internal AND user is in guild.
            if (shouldForwardToUser && message.attachments && message.attachments.size > 0) {
                try {
                    // Validate all attachments before sending any
                    for (let attachment of message.attachments) {
                        if (client.config.file_extensions.allowed_file_extensions_enabled === true) {
                            const attachmentObj = attachment[1];
                            if (!isExtensionAllowed(attachmentObj, client.config.file_extensions.allowed_file_extensions)) {
                                const errorEmbed = new EmbedBuilder()
                                    .setDescription(lang.attachments["user-blacklisted-extension"] != "" ? lang.attachments["user-blacklisted-extension"].replace(`{{ATTACHMENT}}`, `${attachmentObj.name}`) : `**Attachment \`(${attachmentObj.name})\` contains a blacklisted extension and was not sent!**`)
                                    .setColor(client.config.active_ticket_settings.ticket_staff_embed_color);
                                await message.channel.send({ embeds: [errorEmbed] }).catch(e => { func.handle_errors(e, client, `messageCreate.js`, null) });
                                await message.react('❌').catch(() => {});
                                return;
                            }
                        }
                    }

                    // Check total file size and chunk if necessary
                    const filesToSend = [];
                    let totalSize = 0;
                    const MAX_TOTAL_SIZE = 25 * 1024 * 1024; // 25MB total limit (Discord's limit is 25MB per message)
                    
                    for (let attachment of message.attachments) {
                        const fileSize = attachment[1].size || 0;
                        if (totalSize + fileSize > MAX_TOTAL_SIZE) {
                            // Send current batch first
                            if (filesToSend.length > 0) {
                                try {
                                    const dmRes = await func.sendDMWithRetry(user, { files: filesToSend }, { maxAttempts: 2, baseDelayMs: 500 });
                                    const filesSent = dmRes && dmRes.message ? dmRes.message : null;
                                    if (filesSent && filesSent.id) {
                                        staffForward.filesMessageId = filesSent.id;
                                        staffForward.dmChannelId = filesSent.channel?.id || staffForward.dmChannelId;
                                    }
                                } catch (err) {
                                    console.error('Error sending file batch:', err);
                                    await message.reply("Some files were too large to send. Please try sending them individually.").catch(() => {});
                                }
                            }
                            
                            // Start new batch
                            filesToSend.length = 0;
                            totalSize = 0;
                        }
                        
                        filesToSend.push({ attachment: attachment[1].attachment, name: attachment[1].name });
                        totalSize += fileSize;
                    }
                    
                    // Send remaining files
                    if (filesToSend.length > 0) {
                        try {
                            const dmRes2 = await func.sendDMWithRetry(user, { files: filesToSend }, { maxAttempts: 2, baseDelayMs: 600 });
                            const filesSent = dmRes2 && dmRes2.message ? dmRes2.message : null;
                            if (filesSent && filesSent.id) {
                                staffForward.filesMessageId = filesSent.id;
                                staffForward.dmChannelId = filesSent.channel?.id || staffForward.dmChannelId;
                            }
                        } catch (err) {
                            if (err.code === 40005) {
                                // Request entity too large - try sending files individually
                                console.log(`Request entity too large, attempting to send files individually for user ${user.id}`);
                                
                                let successCount = 0;
                                for (const file of filesToSend) {
                                    try {
                                        const dmInd = await func.sendDMWithRetry(user, { files: [file] }, { maxAttempts: 2, baseDelayMs: 600 });
                                        const individualSent = dmInd && dmInd.message ? dmInd.message : null;
                                        if (individualSent && individualSent.id) {
                                            successCount++;
                                            staffForward.dmChannelId = individualSent.channel?.id || staffForward.dmChannelId;
                                        }
                                    } catch (individualErr) {
                                        console.error(`Failed to send individual file ${file.name}:`, individualErr);
                                        if (individualErr.code === 40005) {
                                            await message.reply(`File \`${file.name}\` is too large to send. Discord has a 25MB file size limit.`).catch(() => {});
                                        }
                                    }
                                }
                                
                                if (successCount > 0) {
                                    await message.reply(`Sent ${successCount} out of ${filesToSend.length} files. Some files were too large.`).catch(() => {});
                                } else {
                                    await message.reply("All files were too large to send. Discord has a 25MB file size limit.").catch(() => {});
                                }
                            } else {
                                throw err; // Re-throw non-size-related errors
                            }
                        }
                    }
                } catch (err) {
                    if (err.code === 40005) {
                        await message.reply("The files you're trying to send are too large. Discord has a 25MB file size limit per file and 25MB total per message.").catch(() => {});
                    } else {
                        func.handle_errors(err, client, `messageCreate.js`, null);
                        await message.reply("There was an error sending your attachment. Please try again.").catch(() => {});
                    }
                }
            }

            if (shouldForwardToUser && message.content.startsWith(`${prefix}me`)) {
                const replyContent = message.content.slice(`${prefix}me`.length).trim();
                if (!replyContent) {
                    return message.reply("Please provide a message to send.");
                }
				try {
                    logger.event('StaffReply.me', {
                        channelId: message.channel.id,
                        staffId: message.author.id,
                        targetId: user.id,
                        content: replyContent
                    });
					const isUrlOnly = /^https?:\/\/\S+$/i.test(replyContent);
                    if (isUrlOnly) {
                        const dmText = await func.sendDMWithRetry(user, replyContent, { maxAttempts: 2, baseDelayMs: 500 });
                        if (!dmText.delivered) {
                            logger.event('StaffReply.me.dmFailed', {
                                channelId: message.channel.id,
                                staffId: message.author.id,
                                targetId: user.id,
                                error: dmText.error ? (dmText.error.message || String(dmText.error)) : 'unknown'
                            });
                            await notifyDeliveryIssue(
                                message.channel,
                                `Could not DM <@${user.id}> for this staff reply. They may have DMs disabled.`
                            );
                            await message.reply("There was an error sending your message. The user may have DMs disabled.").catch(() => {});
                            return;
                        }
                        const sent = dmText && dmText.message ? dmText.message : null;
                        if (sent && sent.id) {
                            staffForward.textMessageIds.push(sent.id);
                            staffForward.dmChannelId = sent.channel?.id || staffForward.dmChannelId;
                        }
                        return await db.set(`StaffForwardMap.${message.id}`, staffForward).catch(e => func.handle_errors(e, client, `messageCreate.js`, null));
                    }
                    const authorInfo = func.getStaffReplyAuthorInfo(staffMember, message.author);
                    const replyEmbed = new EmbedBuilder()
                        .setAuthor({ 
                            name: `${authorInfo.displayName} (${authorInfo.roleName})`, 
                            iconURL: authorInfo.avatarURL
                        })
                        .setDescription(replyContent)
                        .setColor(client.config.bot_settings.main_color)
                    
                    const dmEmb = await func.sendDMWithRetry(user, { embeds: [replyEmbed] }, { maxAttempts: 2, baseDelayMs: 600 });
                    if (!dmEmb.delivered) {
                        logger.event('StaffReply.me.embedFailed', {
                            channelId: message.channel.id,
                            staffId: message.author.id,
                            targetId: user.id,
                            error: dmEmb.error ? (dmEmb.error.message || String(dmEmb.error)) : 'unknown'
                        });
                        await notifyDeliveryIssue(
                            message.channel,
                            `Could not DM <@${user.id}> for this staff reply. They may have DMs disabled.`
                        );
                        await message.reply("There was an error sending your message. The user may have DMs disabled.").catch(() => {});
                        return;
                    }
                    const sent = dmEmb && dmEmb.message ? dmEmb.message : null;
                    if (sent && sent.id) {
                        staffForward.textMessageIds.push(sent.id);
                        staffForward.dmChannelId = sent.channel?.id || staffForward.dmChannelId;
                    }
                } catch (error) {
                    console.error('Error sending reply:', error);
                    await message.reply("There was an error sending your message. Please try again.");
                }

            } else if (shouldForwardToUser && message.content.startsWith(`${prefix}r`)) {
                if (ticketType && ticketType["anonymous-only-replies"] === false) {
                    const allowedRoles = client.config.role_ids.role_ids_anonymous_cmd;
                    if (!func.memberHasAnyRole(staffMember, allowedRoles)) {
                        return message.reply("You do not have permission to use this command.");
                    }
                }

                const replyContent = message.content.slice(`${prefix}r`.length).trim();
                if (!replyContent) {
                    return message.reply("Please provide a message to send.");
                }
                try {
                    logger.event('StaffReply.r', {
                        channelId: message.channel.id,
                        staffId: message.author.id,
                        targetId: user.id,
                        content: replyContent
                    });
                    const dmAnon = await func.sendDMWithRetry(user, replyContent, { maxAttempts: 2, baseDelayMs: 600 });
                    if (!dmAnon.delivered) {
                        logger.event('StaffReply.r.dmFailed', {
                            channelId: message.channel.id,
                            staffId: message.author.id,
                            targetId: user.id,
                            error: dmAnon.error ? (dmAnon.error.message || String(dmAnon.error)) : 'unknown'
                        });
                        await notifyDeliveryIssue(
                            message.channel,
                            `Could not DM <@${user.id}> for this anonymous reply. They may have DMs disabled.`
                        );
                        await message.reply("There was an error sending your message. The user may have DMs disabled.").catch(() => {});
                        return;
                    }
                    const sent = dmAnon && dmAnon.message ? dmAnon.message : null;
                    if (sent && sent.id) {
                        staffForward.textMessageIds.push(sent.id);
                        staffForward.dmChannelId = sent.channel?.id || staffForward.dmChannelId;
                    }
                    await message.react('🅰️');
                } catch (error) {
                    console.error('Error sending anonymous reply:', error);
                    await message.reply("There was an error sending your message. Please try again.");
                }

            } else if (message.content.startsWith(`${prefix}close`)) {
                const reason = message.content.slice(`${prefix}close`.length).trim() || 'No Reason Provided.';
                const closed = await func.closeTicket(client, message.channel, staffMember || message.author, reason);
                if (closed === 'queued') {
                    await message.reply('This ticket is already closing. It will be closed when Discord is available.').catch(() => {});
                }
            
            } else if (message.content.startsWith(prefix)) {
                const args = message.content.slice(prefix.length).trim().split(/ +/);
                const command = args.shift().toLowerCase();
                if (!client.commands.has(command)) return;
                if (command.toLowerCase() === "ticketinfo" || command.toLowerCase() === "ticketcheetos" || command.toLowerCase() === "ticketuserinfo") return;
                client.commands.get(command)(client, message);

			} else if (shouldForwardToUser) {
                const replyContent = message.content;
                 if (!replyContent) {
                    return;
                }

                if (ticketType && ticketType["anonymous-only-replies"] === true) {
                    try {
                        logger.event('StaffReply.plainAnon', {
                            channelId: message.channel.id,
                            staffId: message.author.id,
                            targetId: user.id,
                            content: replyContent
                        });
                        const dmAnon2 = await func.sendDMWithRetry(user, replyContent, { maxAttempts: 2, baseDelayMs: 600 });
                        if (!dmAnon2.delivered) {
                            logger.event('StaffReply.plainAnon.dmFailed', {
                                channelId: message.channel.id,
                                staffId: message.author.id,
                                targetId: user.id,
                                error: dmAnon2.error ? (dmAnon2.error.message || String(dmAnon2.error)) : 'unknown'
                            });
                            await notifyDeliveryIssue(
                                message.channel,
                                `Could not DM <@${user.id}> for this anonymous reply. They may have DMs disabled.`
                            );
                            await message.reply("There was an error sending your message. The user may have DMs disabled.").catch(() => {});
                            return;
                        }
                        const sent = dmAnon2 && dmAnon2.message ? dmAnon2.message : null;
                        if (sent && sent.id) {
                            staffForward.textMessageIds.push(sent.id);
                            staffForward.dmChannelId = sent.channel?.id || staffForward.dmChannelId;
                        }
                        await message.react('🅰️');
                    } catch (error) {
                        console.error('Error sending anonymous reply:', error);
                        await message.reply("There was an error sending your message. Please try again.");
                    }
				} else {
					try {
						const isUrlOnly = /^https?:\/\/\S+$/i.test(replyContent);
						if (isUrlOnly) {
                            logger.event('StaffReply.plainUrl', {
                                channelId: message.channel.id,
                                staffId: message.author.id,
                                targetId: user.id,
                                content: replyContent
                            });
                            const dmUrl = await func.sendDMWithRetry(user, replyContent, { maxAttempts: 2, baseDelayMs: 500 });
                            if (!dmUrl.delivered) {
                                logger.event('StaffReply.plainUrl.dmFailed', {
                                    channelId: message.channel.id,
                                    staffId: message.author.id,
                                    targetId: user.id,
                                    error: dmUrl.error ? (dmUrl.error.message || String(dmUrl.error)) : 'unknown'
                                });
                                await notifyDeliveryIssue(
                                    message.channel,
                                    `Could not DM <@${user.id}> for this staff reply. They may have DMs disabled.`
                                );
                                await message.reply("There was an error sending your message. The user may have DMs disabled.").catch(() => {});
                                return;
                            }
                            const sent = dmUrl && dmUrl.message ? dmUrl.message : null;
                            if (sent && sent.id) {
                                staffForward.textMessageIds.push(sent.id);
                                staffForward.dmChannelId = sent.channel?.id || staffForward.dmChannelId;
                            }
							return;
						}
                        const authorInfo = func.getStaffReplyAuthorInfo(staffMember, message.author);
                        const replyEmbed = new EmbedBuilder()
                            .setAuthor({ 
                                name: `${authorInfo.displayName} (${authorInfo.roleName})`, 
                                iconURL: authorInfo.avatarURL
                            })
                            .setDescription(replyContent)
                            .setColor(client.config.bot_settings.main_color)
                        
                        logger.event('StaffReply.plainEmbed', {
                            channelId: message.channel.id,
                            staffId: message.author.id,
                            targetId: user.id,
                            content: replyContent
                        });
                        const dmEmb2 = await func.sendDMWithRetry(user, { embeds: [replyEmbed] }, { maxAttempts: 2, baseDelayMs: 600 });
                        if (!dmEmb2.delivered) {
                            logger.event('StaffReply.plainEmbed.dmFailed', {
                                channelId: message.channel.id,
                                staffId: message.author.id,
                                targetId: user.id,
                                error: dmEmb2.error ? (dmEmb2.error.message || String(dmEmb2.error)) : 'unknown'
                            });
                            await notifyDeliveryIssue(
                                message.channel,
                                `Could not DM <@${user.id}> for this staff reply. They may have DMs disabled.`
                            );
                            await message.reply("There was an error sending your message. The user may have DMs disabled.").catch(() => {});
                            return;
                        }
                        const sent = dmEmb2 && dmEmb2.message ? dmEmb2.message : null;
                        if (sent && sent.id) {
                            staffForward.textMessageIds.push(sent.id);
                            staffForward.dmChannelId = sent.channel?.id || staffForward.dmChannelId;
                        }
                    } catch (error) {
                        console.error('Error sending reply:', error);
                        await message.reply("There was an error sending your message. Please try again.");
                    }
                }
            }

            // Save mapping if any DM messages were sent
            if (staffForward.dmChannelId && (staffForward.textMessageIds.length > 0 || staffForward.filesMessageId)) {
                await db.set(`StaffForwardMap.${message.id}`, staffForward).catch(e => func.handle_errors(e, client, `messageCreate.js`, null));
            }
        }
    } catch (exception) {
        func.handle_errors(exception, client, `messageCreate.js`, null)
    };
};

async function processTicketMessage(message, channel, client) {
    // Check if this is an application communication channel
    const isAppChannel = await db.get(`AppMap.channelToApp.${channel.id}`);
    
    // Collect and validate attachments for inline sending
    const filesToSend = [];
    for (let attachment of message.attachments) {
        if (client.config.file_extensions.allowed_file_extensions_enabled === true) {
            const attachmentObj = attachment[1];
            if (!isExtensionAllowed(attachmentObj, client.config.file_extensions.allowed_file_extensions)) {
                const TicketreplyEmbed = new EmbedBuilder()
                    .setDescription(lang.attachments["user-blacklisted-extension"] != "" ? lang.attachments["user-blacklisted-extension"].replace(`{{ATTACHMENT}}`, `${attachmentObj.name}`) : `**Attachment \`(${attachmentObj.name})\` contains a blacklisted extension and was not sent!**`)
                    .setColor(config.active_ticket_settings.ticket_user_embed_color);
                await message.channel.send({embeds: [TicketreplyEmbed]}).catch((err) => { func.handle_errors(err, client, `messageCreate.js`, null) })
                await message.react('❌')
                return;
            }
        }
        filesToSend.push({ attachment: attachment[1].attachment, name: attachment[1].name });
    }

    // Send combined text + images inline via webhook for proper author spoofing
    const sanitize = (text) => {
        let replyNoEveryone = text.replace(`@everyone`, `@ everyone`)
        let replyNoHere = replyNoEveryone.replace(`@here`, `@ here`)
        return replyNoHere.replace(`<@`, `<@ `)
    }

    // Determine correct channel for webhooks (use parent for threads)
    const isThread = typeof channel.isThread === 'function' ? channel.isThread() : false;
    const webhookChannel = isThread ? channel.parent : channel;
    const threadId = isThread ? channel.id : null;

    // Try to get cached webhook first (cache by parent id if thread), persist until invalid
    let cacheEntry = webhookCache.get(webhookChannel.id);
    let webhook = null;
    if (cacheEntry && cacheEntry.webhook) {
        webhook = cacheEntry.webhook;
    } else if (cacheEntry) {
        // Backward compatibility if a raw webhook object was stored previously
        webhook = cacheEntry;
    }
    
    if (!webhook) {
        try {
            // Check if bot can manage webhooks
            if (!webhookChannel || !webhookChannel.permissionsFor(bots.staffClient(client).user).has('MANAGE_WEBHOOKS')) {
                throw new Error('Bot lacks MANAGE_WEBHOOKS permission');
            }
            
            const webhooks = await webhookChannel.fetchWebhooks();
            webhook = webhooks.find(wh => wh.name === "Ticket Webhook");
            
            if (!webhook) {
                webhook = await webhookChannel.createWebhook({
                    name: "Ticket Webhook",
                    avatar: message.author.displayAvatarURL()
                });
            }
            
            // Cache the webhook for future use (no TTL; cleared on failure)
            webhookCache.set(webhookChannel.id, { webhook });
            
        } catch (webhookError) {
            console.error(`Failed to create/fetch webhook in channel ${webhookChannel?.id || 'unknown'}:`, webhookError);
            
            // Attempt a single immediate retry to create/fetch the webhook before fallback
            try {
                const webhooksRetry = await webhookChannel.fetchWebhooks();
                webhook = webhooksRetry.find(wh => wh.name === "Ticket Webhook");
                if (!webhook) {
                    webhook = await webhookChannel.createWebhook({
                        name: "Ticket Webhook",
                        avatar: message.author.displayAvatarURL()
                    });
                }
                webhookCache.set(webhookChannel.id, { webhook });
            } catch (retryError) {
                console.error(`Retry failed to create/fetch webhook in channel ${webhookChannel?.id || 'unknown'}:`, retryError);
                
                // Fallback: send message directly to channel
                if (message.content) {
                    await channel.send({
                        content: `**${message.author.username}:** ${message.content}`,
                        files: filesToSend
                    }).catch(err => func.handle_errors(err, client, `messageCreate.js`, null));
                } else if (filesToSend.length > 0) {
                    await channel.send({
                        content: `**${message.author.username}** sent an attachment:`,
                        files: filesToSend
                    }).catch(err => func.handle_errors(err, client, `messageCreate.js`, null));
                }
                return; // Exit early since we handled the message
            }
        }
    } else {
        // Use cached webhook; on send failure we will clear cache and recreate
    }
    
    // For application channels, use plain username (no prefix needed)
    const username = message.author.username;
    
    // For application channels, use plain message content (no prefix needed)
    let messageContent = message.content;

    const hasContent = messageContent && messageContent.trim() !== "";
    let combinedMessage = null;
    let filesMessage = null;
    const textMessageIds = [];

    if (hasContent && message.content.length <= 1900) {
        try {
            combinedMessage = await webhook.send({
                content: sanitize(messageContent),
                username: username,
                avatarURL: message.author.displayAvatarURL(),
                files: filesToSend,
                threadId: threadId || undefined
            });
        } catch (webhookSendError) {
            console.error(`Failed to send webhook message in channel ${webhookChannel.id}:`, webhookSendError);
            
            // Clear the cached webhook as it might be invalid and retry once via a fresh webhook
            clearWebhookCache(webhookChannel.id);
            try {
                const webhooksRetry = await webhookChannel.fetchWebhooks();
                let webhookRetry = webhooksRetry.find(wh => wh.name === "Ticket Webhook");
                if (!webhookRetry) {
                    webhookRetry = await webhookChannel.createWebhook({
                        name: "Ticket Webhook",
                        avatar: message.author.displayAvatarURL()
                    });
                }
                webhookCache.set(webhookChannel.id, { webhook: webhookRetry });
                combinedMessage = await webhookRetry.send({
                    content: sanitize(messageContent),
                    username: username,
                    avatarURL: message.author.displayAvatarURL(),
                    files: filesToSend,
                    threadId: threadId || undefined
                });
            } catch (retryErr) {
                console.error(`Retry failed to send webhook message in channel ${webhookChannel.id}:`, retryErr);
                // Final fallback to direct channel message
                try {
                    await channel.send({
                        content: `**${message.author.username}:** ${message.content}`,
                        files: filesToSend
                    });
                } catch (err) {
                    // Ignore AbortError (user aborted/canceled); handle others normally
                    if (!err || err.name !== 'AbortError') {
                        func.handle_errors(err, client, `messageCreate.js`, null);
                    }
                }
            }
        }
    } else {
        if (filesToSend.length > 0) {
            try {
                filesMessage = await webhook.send({
                    username: username,
                    avatarURL: message.author.displayAvatarURL(),
                    files: filesToSend,
                    threadId: threadId || undefined
                });
            } catch (webhookSendError) {
                console.error(`Failed to send webhook files in channel ${webhookChannel.id}:`, webhookSendError);
                
                // Clear cache and retry once via a fresh webhook
                clearWebhookCache(webhookChannel.id);
                try {
                    const webhooksRetry = await webhookChannel.fetchWebhooks();
                    let webhookRetry = webhooksRetry.find(wh => wh.name === "Ticket Webhook");
                    if (!webhookRetry) {
                        webhookRetry = await webhookChannel.createWebhook({
                            name: "Ticket Webhook",
                            avatar: message.author.displayAvatarURL()
                        });
                    }
                    webhookCache.set(webhookChannel.id, { webhook: webhookRetry });
                    filesMessage = await webhookRetry.send({
                        username: username,
                        avatarURL: message.author.displayAvatarURL(),
                        files: filesToSend,
                        threadId: threadId || undefined
                    });
                } catch (retryErr) {
                    console.error(`Retry failed to send webhook files in channel ${webhookChannel.id}:`, retryErr);
                    // Final fallback to direct channel message
                    try {
                        await channel.send({
                            content: `**${message.author.username}** sent an attachment:`,
                            files: filesToSend
                        });
                    } catch (err) {
                        if (!err || err.name !== 'AbortError') {
                            func.handle_errors(err, client, `messageCreate.js`, null);
                        }
                    }
                }
            }
        }
        if (hasContent) {
            for (let i = 0; i < messageContent.length; i += 1900) {
                const toSend = messageContent.substring(i, Math.min(messageContent.length, i + 1900));
                try {
                    const sent = await webhook.send({
                        content: sanitize(toSend),
                        username: username,
                        avatarURL: message.author.displayAvatarURL(),
                        threadId: threadId || undefined
                    });
                    if (sent && sent.id) textMessageIds.push(sent.id);
                } catch (webhookSendError) {
                    console.error(`Failed to send webhook text chunk in channel ${webhookChannel.id}:`, webhookSendError);
                    
                    // Clear cache and retry once via a fresh webhook for this chunk
                    clearWebhookCache(webhookChannel.id);
                    try {
                        const webhooksRetry = await webhookChannel.fetchWebhooks();
                        let webhookRetry = webhooksRetry.find(wh => wh.name === "Ticket Webhook");
                        if (!webhookRetry) {
                            webhookRetry = await webhookChannel.createWebhook({
                                name: "Ticket Webhook",
                                avatar: message.author.displayAvatarURL()
                            });
                        }
                        webhookCache.set(webhookChannel.id, { webhook: webhookRetry });
                        const sent = await webhookRetry.send({
                            content: sanitize(toSend),
                            username: username,
                            avatarURL: message.author.displayAvatarURL(),
                            threadId: threadId || undefined
                        });
                        if (sent && sent.id) textMessageIds.push(sent.id);
                    } catch (retryErr) {
                        console.error(`Retry failed for webhook text chunk in channel ${webhookChannel.id}:`, retryErr);
                        // Final fallback to direct channel message for this chunk
                        try {
                            await channel.send({
                                content: `**${message.author.username}:** ${toSend}`
                            });
                        } catch (err) {
                            if (!err || err.name !== 'AbortError') {
                                func.handle_errors(err, client, `messageCreate.js`, null);
                            }
                        }
                    }
                }
            }
        }
    }

    // Persist mapping for message edits
    try {
        await db.set(`ForwardMap.${message.id}`, {
            channelId: channel.id,
            combinedMessageId: combinedMessage && combinedMessage.id ? combinedMessage.id : null,
            filesMessageId: filesMessage && filesMessage.id ? filesMessage.id : null,
            textMessageIds: textMessageIds
        });
    } catch (e) {
        func.handle_errors(e, client, `messageCreate.js`, null);
    }
    
    // No notification needed for application channels - the webhook message is sufficient
}

const SELF_CLOSE_COMMANDS = new Set(['close', 'close ticket']);
const SELF_CLOSE_CANCEL_WORD = 'cancel';
const SELF_CLOSE_PICK_TIMEOUT_MS = 30000;
const SELF_CLOSE_REASON_TIMEOUT_MS = 120000;

function isSelfCloseCommand(content) {
    const normalized = String(content || '').trim().replace(/\s+/g, ' ').toLowerCase();
    return SELF_CLOSE_COMMANDS.has(normalized);
}

async function findSelfClosableTickets(activeTickets) {
    const closable = [];
    for (const ticket of activeTickets) {
        if (ticket.type !== 'regular') continue;
        const identity = await func.resolveTicketIdentity(ticket.channel);
        const questionFile = func.findQuestionFileForTicketType(identity.ticketType);
        if (questionFile?.internal) continue;
        closable.push({ ...ticket, questionFile });
    }
    return closable;
}

async function handleSelfCloseRequest(message, activeTickets, client) {
    const closable = await findSelfClosableTickets(activeTickets);
    if (closable.length === 0) {
        await message.channel.send("You have no tickets you can close yourself.").catch(() => {});
        return;
    }

    usersSelectingTicket.add(message.author.id);
    try {
        const ticket = closable.length === 1 ? closable[0] : await pickTicketToClose(message, closable, client);
        if (!ticket) return;

        const reason = await askSelfCloseReason(message, ticket);
        if (!reason) return;

        const closed = await func.closeTicket(bots.staffClient(client), ticket.channel, message.author, reason, func.CLOSE_TYPES.self);
        if (closed === 'queued') {
            await message.channel.send('That ticket is already closing. It will be closed when Discord is available.').catch(() => {});
            return;
        }
        if (!closed) {
            await message.channel.send("Could not close your ticket. Please try again or message the team.").catch(() => {});
            return;
        }
        if (ticket.questionFile?.send_close_dm === false) {
            await message.channel.send(`Your ${ticket.ticketInfo.title} ticket has been closed.`).catch(() => {});
        }
    } finally {
        usersSelectingTicket.delete(message.author.id);
    }
}

async function pickTicketToClose(message, tickets, client) {
    const ticketList = tickets.map((t, idx) => `${idx + 1}) ${t.ticketInfo.title}`).join('\n');
    const pickEmbed = new EmbedBuilder()
        .setTitle("Close a Ticket")
        .setDescription("Reply with the number of the ticket you want to close:")
        .addFields({ name: "Your Active Tickets", value: ticketList })
        .setColor(client.config.bot_settings.main_color);
    const pickMessage = await message.channel.send({ embeds: [pickEmbed] });

    const isValidPick = m => {
        if (m.author.id !== message.author.id) return false;
        const content = m.content.trim();
        return /^[1-9][0-9]*$/.test(content) && parseInt(content) <= tickets.length;
    };
    try {
        const collected = await message.channel.awaitMessages({ filter: isValidPick, max: 1, time: SELF_CLOSE_PICK_TIMEOUT_MS, errors: ['time'] });
        return tickets[parseInt(collected.first().content.trim()) - 1];
    } catch (_) {
        await message.channel.send("No ticket selected. Your tickets stay open.").catch(() => {});
        return null;
    } finally {
        await pickMessage.delete().catch(() => {});
    }
}

async function askSelfCloseReason(message, ticket) {
    await message.channel.send(
        `Why are you closing your ${ticket.ticketInfo.title} ticket? Reply with a reason, or \`${SELF_CLOSE_CANCEL_WORD}\` to keep it open.`
    );

    const hasText = m => m.author.id === message.author.id && m.content.trim() !== '';
    try {
        const collected = await message.channel.awaitMessages({ filter: hasText, max: 1, time: SELF_CLOSE_REASON_TIMEOUT_MS, errors: ['time'] });
        const reason = collected.first().content.trim();
        if (reason.toLowerCase() === SELF_CLOSE_CANCEL_WORD) {
            await message.channel.send("Close cancelled. Your ticket stays open.").catch(() => {});
            return null;
        }
        return reason;
    } catch (_) {
        await message.channel.send("No reason received. Your ticket stays open.").catch(() => {});
        return null;
    }
}