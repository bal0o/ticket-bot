const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const fs = require('fs');
const path = require('path');
const { loadJson } = require('./jsonConfig');
const bots = require('./clients');

const STAFF_APPS_FLAG = 'FeatureFlags.StaffApplications.Enabled';
const MESSAGE_ID_PATH = path.join(__dirname, '..', 'config', 'messageid.json');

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

async function readStaffAppsEnabled(db) {
	try {
		if (db && typeof db.get === 'function') {
			const flag = await db.get(STAFF_APPS_FLAG);
			if (flag !== null && flag !== undefined) return normalizeStaffAppsFlag(flag, true);
		}
	} catch (_) {}

	const config = loadJson('config/config.json', {});
	if (config.bot_settings && config.bot_settings.staff_applications_enabled !== undefined) {
		return normalizeStaffAppsFlag(config.bot_settings.staff_applications_enabled, true);
	}

	const handlerRaw = loadJson('content/handler/handler.json', {});
	return normalizeStaffAppsFlag(handlerRaw.staff_applications_enabled, true);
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
		if (questionFile.staff_application === true && staffAppsEnabled === false) continue;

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

function postedByPublicBot(message, pub) {
	if (!message) return false;
	if (!pub || !pub.user || !message.author) return true;
	return message.author.id === pub.user.id;
}

async function syncPublicPanel(client, staffAppsEnabled) {
	const built = buildPublicPanel(client, staffAppsEnabled);
	const pub = bots.publicClient(client);
	const channelId = client.config && client.config.channel_ids && client.config.channel_ids.post_embed_channel_id;
	const guildId = client.config && client.config.channel_ids && client.config.channel_ids.public_guild_id;
	const stored = readStoredIds();
	const channel = await bots.fetchGuildChannel(pub, guildId, channelId);
	if (!channel) {
		return { updated: 0, created: false, messageId: stored.messageId, error: 'Public bot cannot see post_embed_channel_id in the public guild.', errors: built.errors };
	}

	const found = new Map();
	if (stored.messageId) {
		const storedMessage = await channel.messages.fetch(stored.messageId).catch(() => null);
		if (postedByPublicBot(storedMessage, pub)) found.set(storedMessage.id, storedMessage);
	}

	let readError = null;
	try {
		const recent = await channel.messages.fetch({ limit: 100 });
		for (const message of recent.values()) {
			if (!postedByPublicBot(message, pub)) continue;
			if (messageHasPanelButton(message, built.buttonIds)) found.set(message.id, message);
		}
	} catch (err) {
		readError = err.message || 'Could not read the panel channel.';
	}

	const keepId = found.has(stored.messageId) ? stored.messageId : (stored.messageId || '');
	if (!built.payload || !built.payload.embeds || built.payload.embeds.length === 0) {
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

	const editPayload = {
		embeds: built.payload.embeds,
		components: built.payload.components
	};
	let updated = 0;
	let editError = null;
	for (const message of found.values()) {
		try {
			await message.edit(editPayload);
			updated++;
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
		error: updated === 0 ? (editError || readError) : null,
		errors: built.errors
	};
}

module.exports = {
	STAFF_APPS_FLAG,
	normalizeStaffAppsFlag,
	readStoredIds,
	writeStoredIds,
	readStaffAppsEnabled,
	buildPublicPanel,
	syncPublicPanel
};
