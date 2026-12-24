# Browser libraries

- [polygon-clipping 0.15.7](https://www.npmjs.com/package/polygon-clipping/v/0.15.7) supplies polygon intersection and difference operations. The browser distribution includes splaytree and robust-predicates. See [the license](polygon-clipping-LICENSE.md).
- [osmtogeojson 3.0.0-beta.5](https://www.npmjs.com/package/osmtogeojson/v/3.0.0-beta.5) converts Overpass JSON to water polygons. The browser distribution includes geojson-rewind and osm-polygon-features. See [the license](osmtogeojson-LICENSE).

The converter's bundled custom Lodash 4.15.0 module has been replaced with local JSON helpers in module 2. Preserve the own-property checks and key exclusions when updating the converter. Test duplicate ways, closed polygons and relation holes after changes.
