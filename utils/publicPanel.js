const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const fs = require('fs');
const path = require('path');
const { loadJson } = require('./jsonConfig');
const bots = require('./clients');
const logger = require('./logger');

const STAFF_APPS_FLAG = 'FeatureFlags.StaffApplications.Enabled';
const MESSAGE_ID_PATH = path.join(__dirname, '..', 'config', 'messageid.json');
const CONFIG_PATH = path.join(__dirname, '..', 'config', 'config.json');

function normalizeStaffAppsFlag(flag, fallback) {
	if (flag === null || flag === undefined) return !!fallback;
	if (typeof flag === 'boolean') return flag;
	if (typeof flag === 'number') return flag !== 0;
	if (typeof flag === 'string') {
		const v = flag.trim().toLowerCase();
		if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
		if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false;
	}
	return !!flag;
}

function readStoredIds() {
	const data = loadJson('config/messageid.json', { messageId: '', internalMessageId: '' });
	if (!data || typeof data !== 'object') return { messageId: '', internalMessageId: '' };
	return {
		messageId: typeof data.messageId === 'string' ? data.messageId : '',
		internalMessageId: typeof data.internalMessageId === 'string' ? data.internalMessageId : ''
	};
}

function writeStoredIds(messageId, internalMessageId) {
	const prev = readStoredIds();
	const payload = {
		messageId: messageId != null ? messageId : prev.messageId,
		internalMessageId: internalMessageId != null ? internalMessageId : prev.internalMessageId
	};
	fs.writeFileSync(MESSAGE_ID_PATH, JSON.stringify(payload));
	return payload;
}

function configStaffAppsFlag() {
	const config = loadJson('config/config.json', {});
	if (!config.bot_settings || config.bot_settings.staff_applications_enabled === undefined) return null;
	return normalizeStaffAppsFlag(config.bot_settings.staff_applications_enabled, true);
}

function setStaffAppsEnabled(client, enabled) {
	const value = !!enabled;
	const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
	if (!config.bot_settings || typeof config.bot_settings !== 'object') config.bot_settings = {};
	config.bot_settings.staff_applications_enabled = value;
	fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, '\t') + '\n');

	const holders = [client, bots.publicClient(client), bots.staffClient(client)];
	for (const holder of holders) {
		if (!holder || !holder.config) continue;
		if (!holder.config.bot_settings || typeof holder.config.bot_settings !== 'object') holder.config.bot_settings = {};
		holder.config.bot_settings.staff_applications_enabled = value;
	}
	return value;
}

async function readStaffAppsEnabled(db) {
	const fromConfig = configStaffAppsFlag();
	if (fromConfig !== null) return fromConfig;

	try {
		if (db && typeof db.get === 'function') {
			const flag = await db.get(STAFF_APPS_FLAG);
			if (flag !== null && flag !== undefined) return normalizeStaffAppsFlag(flag, true);
		}
	} catch (_) {}

	const handlerRaw = loadJson('content/handler/handler.json', {});
	return normalizeStaffAppsFlag(handlerRaw.staff_applications_enabled, true);
}

function isStaffApplication(questionFile) {
	if (!questionFile || questionFile.staff_application === undefined) return false;
	return normalizeStaffAppsFlag(questionFile.staff_application, false);
}

function isStaffAppOption(key, opt, questionFile) {
	if (isStaffApplication(questionFile)) return true;
	if (String(key || '').trim().toLowerCase() === 'staff application') return true;
	if (opt && String(opt.question_file || '').toLowerCase() === 'application.json') return true;
	return false;
}

function staffAppButtonIds() {
	const ids = new Set();
	for (const { key, opt, questionFile } of publicPanelOptions()) {
		if (!isStaffAppOption(key, opt, questionFile)) continue;
		if (opt.unique_button_identifier) ids.add(customIdOf(opt));
	}
	return ids;
}

function customIdOf(opt) {
	return String(opt.unique_button_identifier).toLowerCase().replace(/ /g, '');
}

function loadQuestionFile(questionFile) {
	return require(`../content/questions/${questionFile}`);
}

function publicPanelOptions() {
	const handlerData = loadJson('content/handler/options.json', { options: {} });
	const options = [];
	for (const key of Object.keys(handlerData.options || {})) {
		const opt = handlerData.options[key];
		if (!opt || !opt.question_file) continue;
		let questionFile;
		try {
			questionFile = loadQuestionFile(opt.question_file);
		} catch (_) {
			continue;
		}
		if (questionFile.internal) continue;
		options.push({ key, opt, questionFile });
	}
	return options;
}

function publicPanelButtonIds() {
	const ids = new Set();
	for (const entry of publicPanelOptions()) {
		if (!entry.opt.unique_button_identifier) continue;
		ids.add(customIdOf(entry.opt));
	}
	return ids;
}

function buildPublicPanel(client, staffAppsEnabled) {
	const handlerRaw = loadJson('content/handler/handler.json', {});
	const errors = [];
	const rows = [];
	let usedCustoms = '';

	for (const { key, opt, questionFile } of publicPanelOptions()) {
		if (isStaffAppOption(key, opt, questionFile) && staffAppsEnabled === false) continue;

		const buttons = questionFile.active_ticket_button_content;
		if (buttons &&
			buttons.accept && buttons.accept.enabled == false &&
			buttons.deny && buttons.deny.enabled == false &&
			buttons.custom_response_message && buttons.custom_response_message.enabled == false &&
			buttons.make_a_ticket && buttons.make_a_ticket.enabled == false) {
			errors.push(`You need to enable at least one of the holding channel buttons in your question file for ${key}.`);
			continue;
		}

		if (!['PRIMARY', 'SECONDARY', 'DANGER', 'SUCCESS'].includes(opt.button_type)) {
			errors.push(`Could not add ticket type "${key}" due to the button type being incorrect. Please use "PRIMARY", "SECONDARY", "DANGER" or "SUCCESS" only.`);
			continue;
		}
		if (!opt.unique_button_identifier || opt.unique_button_identifier === '') {
			errors.push(`Could not add ticket type "${key}" due to there being no unique identifier set.`);
			continue;
		}

		const customId = customIdOf(opt);
		if (usedCustoms.includes(customId)) {
			errors.push(`Could not submit a ticket type button due to conflicting unique identifiers. (${key} - the name \`${customId}\` is duplicated)`);
			continue;
		}
		usedCustoms = usedCustoms + ` - ` + customId;

		const styleKey = (opt.button_type || 'PRIMARY').toUpperCase();
		const styleEnum = ButtonStyle[styleKey] || ButtonStyle.Primary;

		let row = rows[rows.length - 1];
		if (!row || row.components.length >= 5) {
			row = new ActionRowBuilder();
			rows.push(row);
		}

		const btn = new ButtonBuilder().setCustomId(customId).setLabel(key).setStyle(styleEnum);
		if (opt.button_emoji) btn.setEmoji(opt.button_emoji);
		row.addComponents(btn);

		if (rows.length >= 5 && row.components.length >= 5) break;
	}

	if (rows.length === 0) {
		return { payload: null, errors, buttonIds: publicPanelButtonIds() };
	}

	const pub = bots.publicClient(client);
	const guildId = client.config && client.config.channel_ids && client.config.channel_ids.public_guild_id;
	const guildName = (pub.guilds && pub.guilds.cache.get(guildId) && pub.guilds.cache.get(guildId).name) || 'Server';
	const title = (handlerRaw.title || '').replace('{{SERVER}}', guildName);
	const embed = new EmbedBuilder()
		.setTitle(title)
		.setColor(client.config.bot_settings && client.config.bot_settings.main_color)
		.setDescription(handlerRaw.description || '')
		.setFooter({ text: pub.user.username, iconURL: pub.user.displayAvatarURL() });

	return {
		payload: { embeds: [embed], components: rows },
		errors,
		buttonIds: publicPanelButtonIds()
	};
}

function isPublicPanelMessage(client, message) {
	if (!message || !message.id) return false;
	const stored = readStoredIds();
	if (stored.messageId && String(message.id) === String(stored.messageId)) return true;
	const panelChannel = client && client.config && client.config.channel_ids && client.config.channel_ids.post_embed_channel_id;
	const channelId = message.channelId || (message.channel && message.channel.id);
	if (!panelChannel || String(channelId) !== String(panelChannel)) return false;
	if (messageHasPanelButton(message, publicPanelButtonIds())) return true;
	const authorId = message.author && message.author.id;
	return !!(message.embeds && message.embeds.length && authorId && bots.isOurBotId(client, authorId));
}

function blockPanelDelete(client, message, reason) {
	if (!isPublicPanelMessage(client, message)) return false;
	logger.event('PanelRemoveBlocked', {
		reason,
		messageId: String(message.id),
		channelId: String(message.channelId || (message.channel && message.channel.id) || '')
	});
	return true;
}

const panelLogAt = new Map();

function panelLogSeen(name, messageId) {
	const key = name + ':' + String(messageId);
	const now = Date.now();
	const prev = panelLogAt.get(key);
	if (prev && now - prev < 10000) return true;
	panelLogAt.set(key, now);
	return false;
}

function notePanelDeleted(client, message) {
	if (!isPublicPanelMessage(client, message)) return;
	if (panelLogSeen('removed', message.id)) return;
	logger.event('PanelRemoved', {
		reason: 'messageDelete',
		messageId: String(message.id),
		channelId: String(message.channelId || (message.channel && message.channel.id) || ''),
		embeds: message.embeds ? message.embeds.length : null
	});
}

function notePanelEmbedCleared(client, oldMessage, newMessage) {
	const message = newMessage || oldMessage;
	if (!isPublicPanelMessage(client, message)) return;
	const before = oldMessage && oldMessage.embeds ? oldMessage.embeds.length : 0;
	const after = newMessage && newMessage.embeds ? newMessage.embeds.length : 0;
	if (before > 0 && after === 0) {
		if (panelLogSeen('embed', message.id)) return;
		logger.event('PanelEmbedRemoved', {
			reason: 'messageUpdate',
			messageId: String(message.id),
			channelId: String(message.channelId || '')
		});
	}
}

function messageHasPanelButton(message, buttonIds) {
	const rows = message.components || [];
	for (const row of rows) {
		const comps = row.components || [];
		for (const comp of comps) {
			if (comp.customId && buttonIds.has(comp.customId)) return true;
		}
	}
	return false;
}

function rememberPanelMessage(found, message, bot) {
	if (!message || !message.author || !bot.user || message.author.id !== bot.user.id) return;
	found.set(message.id, message);
}

async function collectPanelMessages(bot, channel, found, buttonIds, storedId, pages) {
	if (!bot || !channel || !channel.messages) return null;
	try {
		if (storedId) {
			const storedMessage = await channel.messages.fetch(storedId).catch(() => null);
			rememberPanelMessage(found, storedMessage, bot);
		}
		let before = null;
		const pageCount = pages || 1;
		for (let page = 0; page < pageCount; page++) {
			const query = { limit: 100 };
			if (before) query.before = before;
			const recent = await channel.messages.fetch(query);
			if (!recent || recent.size === 0) break;
			for (const message of recent.values()) {
				if (messageHasPanelButton(message, buttonIds)) rememberPanelMessage(found, message, bot);
			}
			const oldest = recent.last();
			if (!oldest || recent.size < 100) break;
			before = oldest.id;
		}
		return null;
	} catch (err) {
		return err.message || 'Could not read the panel channel.';
	}
}

function panelBots(client) {
	const list = [];
	const pub = bots.publicClient(client);
	const staff = bots.staffClient(client);
	if (pub) list.push(pub);
	if (staff && staff !== pub) list.push(staff);
	return list;
}

async function findPanelMessages(client, guildId, channelId, buttonIds, storedId, searchAll) {
	const found = new Map();
	let channel = null;
	let readError = null;
	for (const bot of panelBots(client)) {
		const candidate = await bots.fetchGuildChannel(bot, guildId, channelId);
		if (candidate && !channel) channel = candidate;
		const err = await collectPanelMessages(bot, candidate, found, buttonIds, storedId, 5);
		if (err) readError = err;
	}
	if (found.size > 0 && !searchAll) return { found, channel, readError };

	for (const bot of panelBots(client)) {
		let guild = bot.guilds && bot.guilds.cache.get(String(guildId));
		if (!guild && bot.guilds) guild = await bot.guilds.fetch(String(guildId)).catch(() => null);
		if (!guild) continue;
		if (guild.channels && guild.channels.fetch) await guild.channels.fetch().catch(() => null);
		const channels = guild.channels.cache;
		for (const candidate of channels.values()) {
			if (!candidate || candidate.isThread?.() || !candidate.isTextBased?.() || !candidate.messages) continue;
			if (channel && candidate.id === channel.id) continue;
			await collectPanelMessages(bot, candidate, found, buttonIds, storedId, 1);
		}
	}
	return { found, channel, readError };
}

function rowCustomIds(rows) {
	const ids = [];
	for (const row of rows || []) {
		const json = typeof row.toJSON === 'function' ? row.toJSON() : row;
		for (const comp of json.components || []) {
			if (comp.custom_id) ids.push(comp.custom_id);
		}
	}
	return ids;
}

function buttonCustomId(comp) {
	if (!comp) return '';
	if (comp.data && comp.data.custom_id) return comp.data.custom_id;
	if (comp.customId) return comp.customId;
	if (typeof comp.toJSON === 'function') return comp.toJSON().custom_id || '';
	return '';
}

function withoutButtonIds(rows, dropIds) {
	if (!dropIds || dropIds.size === 0) return rows || [];
	const kept = [];
	for (const row of rows || []) {
		const comps = (row.components || []).filter(comp => !dropIds.has(buttonCustomId(comp)));
		if (comps.length === 0) continue;
		const rebuilt = new ActionRowBuilder();
		rebuilt.addComponents(comps);
		kept.push(rebuilt);
	}
	return kept;
}

async function syncPublicPanel(client, staffAppsEnabled, searchAll) {
	const built = buildPublicPanel(client, staffAppsEnabled);
	const channelId = client.config && client.config.channel_ids && client.config.channel_ids.post_embed_channel_id;
	const guildId = client.config && client.config.channel_ids && client.config.channel_ids.public_guild_id;
	const stored = readStoredIds();
	const dropIds = staffAppsEnabled === false ? staffAppButtonIds() : new Set();
	const { found, channel, readError } = await findPanelMessages(client, guildId, channelId, built.buttonIds, stored.messageId, searchAll === true);
	const keepId = found.has(stored.messageId) ? stored.messageId : (stored.messageId || '');

	if (!channel && found.size === 0) {
		return { updated: 0, created: false, messageId: keepId, error: 'Public bot cannot see post_embed_channel_id in the public guild.', errors: built.errors };
	}

	if (!built.payload || !built.payload.embeds || built.payload.embeds.length === 0) {
		if (staffAppsEnabled === false && found.size > 0) {
			return editPanelMessages(found, null, stored, keepId, built.errors, readError, dropIds);
		}
		return {
			updated: 0,
			created: false,
			messageId: keepId,
			error: found.size ? null : (readError || 'No valid ticket types could be rendered for the main embed.'),
			errors: built.errors
		};
	}

	if (found.size === 0) {
		if (readError) {
			return { updated: 0, created: false, messageId: keepId, error: readError, errors: built.errors };
		}
		const sent = await channel.send(built.payload);
		writeStoredIds(sent.id, null);
		return { updated: 1, created: true, messageId: sent.id, error: null, errors: built.errors };
	}

	return editPanelMessages(found, built.payload, stored, keepId, built.errors, readError, dropIds);
}

async function editPanelMessages(found, payload, stored, keepId, errors, readError, dropIds) {
	const editPayload = payload
		? { embeds: payload.embeds, components: withoutButtonIds(payload.components, dropIds) }
		: { components: [] };
	let updated = 0;
	let editError = null;
	const messageIds = [];
	const channelIds = [];
	let buttons = rowCustomIds(editPayload.components);
	for (const message of found.values()) {
		try {
			let outgoing = editPayload;
			if (!payload && message.embeds && message.embeds.length) {
				outgoing = {
					embeds: message.embeds.map(embed => EmbedBuilder.from(embed)),
					components: []
				};
			}
			if (message.embeds && message.embeds.length && (!outgoing.embeds || outgoing.embeds.length === 0)) {
				logger.event('PanelEmbedClearBlocked', {
					reason: 'editPanelMessages',
					messageId: String(message.id),
					channelId: String(message.channelId || '')
				});
				outgoing = {
					...outgoing,
					embeds: message.embeds.map(embed => EmbedBuilder.from(embed))
				};
			}
			if (dropIds && dropIds.size > 0 && outgoing.components) {
				outgoing = { ...outgoing, components: withoutButtonIds(outgoing.components, dropIds) };
			}
			buttons = rowCustomIds(outgoing.components);
			await message.edit(outgoing);
			updated++;
			messageIds.push(String(message.id));
			channelIds.push(String(message.channelId || ''));
			logger.event('PanelEdit', {
				messageId: String(message.id),
				channelId: String(message.channelId || ''),
				buttons
			});
		} catch (err) {
			editError = err.message || 'Could not edit the panel message.';
		}
	}

	const messageId = found.has(stored.messageId) ? stored.messageId : (found.keys().next().value || keepId);
	if (updated > 0 && messageId) writeStoredIds(messageId, null);
	return {
		updated,
		created: false,
		messageId,
		messageIds,
		channelIds,
		buttons,
		error: updated === 0 ? (editError || readError) : null,
		errors
	};
}

module.exports = {
	STAFF_APPS_FLAG,
	normalizeStaffAppsFlag,
	readStoredIds,
	writeStoredIds,
	readStaffAppsEnabled,
	setStaffAppsEnabled,
	isStaffApplication,
	isStaffAppOption,
	isPublicPanelMessage,
	blockPanelDelete,
	notePanelDeleted,
	notePanelEmbedCleared,
	buildPublicPanel,
	syncPublicPanel
};
