-- S5 (0135) carried every `forward_auth:<domainId>` row onto its domain and the
-- panel read the column first for one release. This removes the rows, and with
-- them the fallback: `domains.forward_auth` is the only store now.
DELETE FROM `settings` WHERE `key` >= 'forward_auth:' AND `key` < 'forward_auth;';
