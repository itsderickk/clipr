-- Clippa — demo data
--
-- Option A (no Node needed): paste db/schema.sql, then this whole file, into the
-- Neon SQL editor and run it. Option B: DATABASE_URL=postgresql://... node scripts/seed.mjs
--
-- Creates a 'clippa' creator and four ACTIVE campaigns at $1,250 each ($5,000
-- live budget). The creator wallet is a placeholder nobody holds a key for, and
-- the campaigns have no escrow wallet, so their budgets are display-only.
-- Idempotent: does nothing if a 'clippa' user already exists.

with creator as (
  insert into users (wallet, username)
  select 'C1iprCampaignSeedCreator1111111111111111111', 'clippa'
  where not exists (select 1 from users where username = 'clippa')
  returning id
)
insert into campaigns
  (creator_id, title, description, source_url, platforms, rate_per_thousand,
   budget_cents, min_views, max_payout_cents, requirements, status)
select creator.id, v.title, v.description, 'https://github.com/itsderickk/clipr', v.platforms::text[], v.rate,
       125000, 1000, 25000, v.reqs, 'ACTIVE'
from creator cross join (values
  ('Clippa TikTok launch clips',
   'Make short TikToks about Clippa: creators fund a campaign, clippers post, and every verified 1,000 views pays out. Show the dashboard or a payout moment in the first 3 seconds.',
   '{tiktok}', 100, 'Vertical 9:16 · captions on · tag @clippa'),
  ('Clippa YouTube Shorts explainers',
   'Explain Clippa in under 60 seconds on YouTube Shorts: how campaigns are funded, how views are verified, and how clippers get paid in USDC.',
   '{youtube}', 150, 'Vertical 9:16 · under 60s · link clippa in the description'),
  ('Clippa Instagram Reels',
   'Reels about clipping for Clippa campaigns: a day of clipping, first payout, or picking a campaign. Keep it fast and caption every line.',
   '{instagram}', 80, 'Vertical 9:16 · captions on · tag @clippa'),
  ('Clippa posts on X',
   'Post clips or short videos on X that show what Clippa is and why clippers use it. Threads with an attached clip count if the clip is yours.',
   '{x}', 120, 'Native video · mention @clippa · no reposted footage')
) as v(title, description, platforms, rate, reqs);

-- ---------------------------------------------------------------------------
-- RESET: remove the rows created by scripts/seed.mjs (current and older demo seeds)
-- (safe order for foreign keys)
-- ---------------------------------------------------------------------------
-- delete from ledger_entries where campaign_id in (select c.id from campaigns c join users u on u.id = c.creator_id where u.username in ('clippa', 'clipr', 'demo-creator'));
-- delete from submissions where campaign_id in (select c.id from campaigns c join users u on u.id = c.creator_id where u.username in ('clippa', 'clipr', 'demo-creator'));
-- delete from campaigns   where creator_id  in (select id from users where username in ('clippa', 'clipr', 'demo-creator'));
-- delete from users       where username in ('clippa', 'clipr', 'demo-creator');
