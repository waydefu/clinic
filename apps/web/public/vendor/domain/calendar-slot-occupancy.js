/**
 * Whether a block takes the wanted slot. First visits and follow-ups overlap on
 * the clock by design, so a booking only takes its own line, or the other line
 * at the very same start; a busy time takes both. Touching ends do not overlap.
 * Anything unreadable (a time, or a booking without its line) counts as taken.
 */
export function calendarBlockTakesSlot(block, slot) {
    const start = Date.parse(slot.startsAt);
    const from = Date.parse(block.startsAt);
    if (from >= Date.parse(slot.endsAt) || Date.parse(block.endsAt) <= start)
        return false;
    return (block.kind === 'busy' ||
        slot.bookingKind === null ||
        block.bookingKind == null ||
        block.bookingKind === slot.bookingKind ||
        from === start);
}
