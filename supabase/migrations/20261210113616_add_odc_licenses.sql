-- Open Data Commons licences for openly published orthomosaics:
-- ODC-BY 1.0 (attribution) and ODbL 1.0 (attribution + share-alike).
alter type "public"."License" add value if not exists 'ODC-BY';
alter type "public"."License" add value if not exists 'ODbL';
