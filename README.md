# Reef viewer

Coral reef survey plots in 3D, linked to the photos they were made from and to their orthomosaic maps. Click any spot in the 3D model, a photo or the map, and the other two show the same spot.

Click the site name at the top to switch plots.

Photos, orthomosaics and elevation models are open data from NOAA Fisheries, Pacific Islands Fisheries Science Center. The page streams the orthomosaic straight from NOAA's public storage. The 3D models were made from the photos with COLMAP and Gaussian splatting, and are for looking, not for measuring. Measure on the orthomosaic.

This is not an official NOAA product.

Built with [three.js](https://threejs.org) and [Spark](https://sparkjs.dev). Their licenses are in `lib/`.
