# Seeding data (B§4 "Seeding")

Final results only. No odds, no play-by-play, no ball-by-ball data. Each source's terms need the
legal review the spec requires before launch (B§12).

| Path | Source | Content |
|---|---|---|
| history/fb/leagues | football-data.co.uk | EPL, La Liga, Bundesliga, Serie A, Ligue 1, 2016-17 to 2026-27 (Div, Date, teams, full-time goals) |
| history/fb/ucl | openfootball/champions-league (CC0) | Champions League 2016-17 to 2025-26 |
| history/nfl/games.csv | nflverse/nfldata | NFL games 2015–2026, result columns only |
| history/nba | ESPN public scoreboard (scripts/fetch-nba-history.ts) | NBA regular season, play-in, playoffs |
| history/ten | tennis-data.co.uk (scripts/prep-tennis.ts) | ATP and WTA 2016–2026, results columns |
| history/cri | Cricsheet (ODC-BY; scripts/prep-cricket.ts) | IPL and full-member men's internationals 2016–2026: outcome + innings totals |
