# Inkwell Studio

A tablet-first painting, animation and webtoon app for iPad and Apple Pencil. It runs as a native
iPad app (Capacitor) or as a Home Screen web app, works offline, and needs no build step or server.

| Mode | What it is |
|---|---|
| **Illustrate** | Layers, blend modes, brushes, smudge, selection, transform, adjustments, 3D layers |
| **Animate** | Multi-track timeline: flipbook drawings, keyframed motion, live performance capture, onion skin; GIF / video / PNG export |
| **Webtoon** | Long canvas with comic panels, speech balloons, panel-masked layers, smart slicing and a phone scroll preview |

**Inkwell Learning** (the *Learning* switch on the start screen) has interactive courses for
illustration, animation and webtoons: live demos drawn in code, quizzes, guided exercises in a real
canvas, and real artwork to study (public domain, CC0 or CC BY; credits in Learning › Artwork credits).

## Install on iPad

- **SideStore / AltStore (easiest):** add the source
  `https://raw.githubusercontent.com/shaduston07-debug/test-01/download/sidestore.json`, install
  Inkwell Studio from *Browse*; new builds appear under *My Apps › Updates*.
- **Unsigned .ipa:** every push builds one on GitHub (`.github/workflows/ios.yml`); download it from
  *Releases* or the `download` branch and install with Sideloadly or AltStore.
- **Xcode (Mac):** `npm install`, then `npm run ios` opens the project in `ios/`; pick your team under
  *Signing & Capabilities* and run. After changing web code, `npm run sync`.
- **Web app:** https://shaduston07-debug.github.io/test-01/ (rebuilt by `.github/workflows/pages.yml`);
  in Safari use *Share › Add to Home Screen*. Local development: `python3 -m http.server 8000`.

Artwork is stored on the device. *Gallery › Backup* writes one `.inkwellbackup` file, keeps automatic
backups in the iPad app, and can back up to a private GitHub repository (cloud backup).

## Features

**Painting**: stamp brushes with pressure, tilt and speed dynamics, StreamLine, grain textures,
colour-mixing brushes, Brush Studio, QuickShape, symmetry; imports Clip Studio `.sut`, Procreate
`.brush` / `.brushset`, images and ibis Paint brush QR codes.

**Layers and tools**: groups, blend modes, clipping, alpha lock, reference layers; fill with gap
closing; selections (automatic, lasso, shapes); transform (freeform, uniform, distort, warp);
adjustments with live preview, liquify, outline, colouring stacks, gradient maps, fisheye lens;
perspective guides (1/2/3-point, curved, fisheye, isometric); text and speech balloons with your own fonts.

**3D layers** (Clip Studio style):
- Planar drawing figures (female / male) with body sliders, saved bodies, rigged hands with finger
  joints, natural wrists and neck, and hit boxes so limbs never pass through the body.
- The 3D window has tabs: Models, Position (pick any part from a list, lock it, turn and move it),
  Body, Shape, Pose, Light, Camera and Lens (presets, fish-eye, flat).
- Posing by rings and arrows, IK, the Hand window, built-in poses, Clip Studio poses and body types,
  BVH import / export.
- Library: creatures, weapons, vehicles and places; Sketchfab, Poly Haven and your own glTF / GLB /
  VRM / FBX / OBJ / `.blend` files; Clip Studio `.clip` canvases with a 3D layer.
- Rasterize to a paintable layer (painterly or clean).

**Animation**: tracks of drawings, motion keyframes, live performance recording, onion skin, loop modes.

**Webtoon**: panel tool with auto layout, balloons, canvas extension, smart slicing, scroll preview.

**Share**: Inkwell, PSD (layered), PDF, JPEG, PNG, TIFF, GIF, animated PNG, MP4 / HEVC; time-lapse
replay and export.

**Tablet**: two / three finger taps for undo / redo (hold to repeat), palm rejection, pinch / rotate /
pan, touch-and-hold eyedropper, floating windows, left- or right-handed layout, keyboard shortcuts.

## Limits

- Clip Studio `.sut` and Procreate brush archives are undocumented, so their import is best effort.
- Clip Studio encrypts the 3D data inside `.clip` files and its own 3D formats (`.cs3c`, `.cs3o`, …):
  only the camera, figure types and an embedded standard model (if any) can be read.
- Safari limits each canvas to about 16.7 megapixels; split very long webtoons into episodes.

## Code layout

```
index.html, css/app.css, css/classic.css   UI shell, styles, classic docked layout
js/main.js            App core: view, input and gestures, tools, render loop, autosave
js/engine.js          Stroke engine (stamping, dynamics, grain, symmetry, smudge, colour mixing, QuickShape)
js/brushes.js         Built-in brushes, procedural tips and grains
js/importers.js       .sut / .brush / .brushset / image brush import;  js/ibis.js  ibis Paint QR brushes
js/doc.js             Document model, compositor, serialization
js/history.js         Undo / redo;  js/histstore.js  undo history kept across restarts
js/layers.js          Layers panel;  js/blendgl.js  extra blend modes
js/tools.js           Fill, selection, transform, adjustments;  js/liquify.js, js/filters.js, js/stacks.js
js/ui.js              Panels, sliders, colour, brushes, actions, gallery, dialogs
js/classic.js         Classic workspace;  js/reference.js  reference window;  js/icons.js  icons
js/perspective.js     Perspective guides
js/anim.js            Animation timeline and export;  js/webtoon.js  panels, balloons, slicing
js/media.js           Photo / video import;  js/video.js  video export;  js/gif.js  GIF encoder
js/exporters.js       PSD, PDF, TIFF, animated PNG writers
js/timelapse.js       Time-lapse capture and export
js/storage.js         IndexedDB;  js/backup.js, js/autobackup.js  backups;  js/keystore.js  Keychain keys
js/platform.js        Native app / Home Screen glue;  js/pool.js, js/worker.js  worker pool
js/palettes.js        Colour palettes;  js/util.js  shared helpers;  js/version.js  build number
js/three3d.js         3D layers: scene, tool, manipulator, panel, lens, rasterize
js/mhbody.js          Figure bodies: planar figures (shaping, hands, wrists, neck, hit boxes) and rigging
js/models3d.js        Built-in models, poses, hand shapes, IK, BVH;  js/painterly.js  painterly rasterize
js/sculpt.js, js/sculpt-worker.js, js/anatomy.js   sculpting engine for bodies and creatures
js/creatures.js, js/world3d.js     creatures; weapons, cities and landscapes
js/assets3d.js, js/blendfile.js, js/clipfile.js   asset library; .blend and .clip readers
js/learn/             Inkwell Learning: screens, courses, demos, exercises, artwork credits, cut player
ios/                  Native iPad app (Capacitor Xcode project)
scripts/              build-www.mjs (copies the app into www/), art credits, Blender model builds
vendor/               three.js, sql.js, JSZip, jsQR, fzstd, mp4-muxer and the built-in models (sources: vendor/models/CREDITS.md)
art/                  Lesson artwork and its credits
```
