# Landing v2, Fable notes

Shots of the current page: review/landing2/cur_m.jpg (390x844), cur_d.jpg (1440x900), older set app/shots/landing_*.png.

## Blunt critique of v1 (my own work)

1. The hero is a template. Logo tiles, two line tagline, paragraph, button, screenshot on the right. Swap the art and it is any SaaS page. The only thing that says "steal" is 14px text inside a screenshot.
2. A judge with 10 seconds reads "White Elephant, but the gifts are stocks" and gets the category, not the feeling. The hook (someone robs Dad of his NVDA and the room screams) is never stated in type. It is buried in step 3 of 4.
3. Too many words. Hero lead is 27 words. Then 4 step cards with 20 to 30 words each, then a quote, then 4 more "why" cards, then 4 trust bullets with sub copy. That is 13 text cards in a row. Nobody reads card 6.
4. The characters, the best asset in the app, appear as three 46px heads peeking over the TV and five at the bottom. Nobody learns you can be a Granny bean or a Burglar bean.
5. The product is shown once (hero). The phone controller is 92px wide on mobile, unreadable. Golden gift, claim screen, fund screen, lobby QR are never shown.
6. "Why it's different" repeats the hero chips as four cards. Pure filler.
7. Onchain block is right in content but heavy: heading + sub + 4 bullets with 2 lines each + receipt + fine print.
8. No motion besides bobbing heads. A game about yoinking gifts should yoink something.
9. Mobile first screen: title tiles, tagline, paragraph, PLAY. The TV art is below the fold. Nothing on screen 1 is specific to this game.

## Art direction v2: "One game night"

Same felt world as phone.html / play.html (felt.css patches, stitched edges, embroidered coins, beans, plum flannel). No new visual language. What changes is the staging.

- Hero is the steal itself, not a description of it. The TV's red steal pennant becomes the headline: "SAM STOLE NVDA FROM DAD!". Under it a little felt stage: victim bean (shocked) on the left, thief bean (smug) on the right, an embroidered stock coin that flies across, a YOINK! starburst that stamps in. It loops through three heists (Sam robs Dad, Granny robs Sam, Dad robs Granny) so the page is literally playing the game. One line under it says what it is, then PLAY.
- Product right after, still on the first desktop screen: felt TV with the real board, the phone controller overlapping, both readable.
- The middle is a timeline of one evening on a gold thread, six stops with a clock tag (7:02 PM The pot ... 7:48 PM Everybody claims). Each stop is one real screen or a live felt prop plus a heading and at most two short lines.
- Beans get their own moment at stop 2: all 8 looks at full size with names, tap to recolor through the 12 colors.
- Motion: coin flight + YOINK stamp in hero, gift shake at "unwrap", golden rays turn slowly, scroll reveals with a small felt wobble. All off under prefers-reduced-motion. No libraries.

## Section plan

1. Hero: wordmark (small), steal pennant headline, heist stage loop, one liner, PLAY + watch, testnet line.
2. Product: TV board + phone, "TV + phones" or "Phones only" as two small tags.
3. One game night (6 stops): Fund the pot / Scan and pick your bean / Unwrap / YOINK (rules as 3 tags) / Golden gift / Claim with a passkey.
4. Demo video (kept as is functionally).
5. Trust: one felt receipt, 4 one line checks, Basescan link, testnet line.
6. Differentiation line + final PLAY with the whole bean cast.
7. Footer.

Dropped: "why" cards, step cards, chips row, section sub copy.
