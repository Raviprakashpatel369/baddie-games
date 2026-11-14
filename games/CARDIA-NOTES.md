# Duel for Cardia — notes

Deck I only, no locations. Engine: `games/cardia.js` (pure, no DOM/network). UI: `public/games/cardia.js` + the
"Duel for Cardia" block in `public/style.css`. Tests: `test/cardia.test.js`, `test/cardia.ui.test.js`, `test/e2e.cardia.test.js`.

## Ability text that was reconstructed (check against your physical cards)
The rulebook doesn't print these, so the wording is a best guess. Each shows a warning in the in-game card info panel.
- 2 Void Mage — remove all modifiers and ongoing tokens from any one played card.
- 3 Surgeon — add -5 influence to the opposing card.
- 7 Palace Guard — add +5 influence to the next card you play.
- 12 Treasurer — place an additional signet on any played card.

## Rule interpretations
- **Judge**: its owner wins every tied encounter (earlier and later ones), as the card says. If both sides hold an active
  Judge, both get a signet from a tie. Mediator ties are ties too, so a Judge wins those.
- **Puppeteer**: the replacement card just takes the old card's place and signets are recomputed. Its ability does not
  trigger as a new loss, and Puppeteer does not re-activate.
- **Treasurer** may target any played card (even the opponent's). If the target is later discarded the signet disappears.
- **Magistra** copies run as if Magistra had the ability ("this card" = Magistra). Only your own played non-Magistra cards
  with current influence >= Magistra's are valid. No valid card = nothing happens.
- **Clockmaker** "previous encounter" = the encounter just before the current one on the table (after removals).
- A card chosen for the round stays in the hand (and counts in the 32-card conservation check) until both reveal.

## Platform additions
Spectators and forfeit are opt-in per game (`spectators: true` in the game def plus `hasPlayer`/`forfeit` hooks):
extra room members spectate (the first two in join order play), people can join mid-game as spectators, and a player who
presses Leave (after a confirm) or stays offline past the grace period (30s, `GRACE_MS`) forfeits.
