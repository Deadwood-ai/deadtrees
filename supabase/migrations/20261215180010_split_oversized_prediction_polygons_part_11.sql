-- DT-1686: the next 2.5 GB of oversized prediction polygons (see 20261215180000).
select internal.dt1686_split_next(2500000000);
