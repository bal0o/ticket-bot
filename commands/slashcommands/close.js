const { SlashCommandBuilder } = require('discord.js');
const func = require('../../utils/functions.js');

module.exports = {
    data: new SlashCommandBuilder()
        .setName('close')
        .setDescription('Close the current ticket with an optional reason.')
        .addStringOption(option =>
            option.setName('reason')
                .setDescription('Reason for closing the ticket')
                .setRequired(false)),
    async execute(interaction, client) {
        await interaction.deferReply({ flags: func.EPHEMERAL });
        const channel = interaction.channel;
        if (!channel.topic || !/^\d{17,19}$/.test(channel.topic)) {
            return interaction.editReply('This is not a valid ticket channel.');
        }
        const reason = interaction.options.getString('reason') || 'No Reason Provided.';
        await interaction.editReply('Closing this ticket. It will be closed when Discord is available.');
        const ok = await func.closeTicket(client, channel, interaction.member, reason);
        const content = ok === true
            ? 'Ticket closed.'
            : ok === 'queued'
                ? 'This ticket is already closing. It will be closed when Discord is available.'
                : 'Could not close this ticket.';
        await interaction.editReply(content).catch(() => {});
    }
}; 