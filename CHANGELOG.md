## [0.48.2](https://github.com/clintools/dicom-curate/compare/v0.48.1...v0.48.2) (2026-12-22)


### Bug Fixes

* apply curateMany's run checks in curateOne ([09b0b60](https://github.com/clintools/dicom-curate/commit/09b0b600d5f1479f0f9a569307851905c7983f72))
* find only table rows when looking up a value ([bc903c3](https://github.com/clintools/dicom-curate/commit/bc903c36a2529c230e49fef2256352af43ca572c))

## [0.48.1](https://github.com/clintools/dicom-curate/compare/v0.48.0...v0.48.1) (2026-12-21)


### Bug Fixes

* keep the looked-up value out of the missing-row error ([06ff866](https://github.com/clintools/dicom-curate/commit/06ff8665a832b3dc7356393c538c0326598ca136))

# [0.48.0](https://github.com/clintools/dicom-curate/compare/v0.47.1...v0.48.0) (2026-12-17)


### Features

* return the listing of a file with no table row ([c92d584](https://github.com/clintools/dicom-curate/commit/c92d5847d910df5b357d04f6411da1077287eab8))

## [0.47.1](https://github.com/clintools/dicom-curate/compare/v0.47.0...v0.47.1) (2026-12-16)


### Bug Fixes

* keep the source SOP Instance UID out of the path in the filename test and docs ([c80b565](https://github.com/clintools/dicom-curate/commit/c80b5659293ce31a010754055bef3b25197be1c9))
* name de-identified files with the mapped SOP Instance UID ([a73dd65](https://github.com/clintools/dicom-curate/commit/a73dd65b0d28b501abf96344d2ec2105a5b06d74))

# [0.47.0](https://github.com/clintools/dicom-curate/compare/v0.46.0...v0.47.0) (2026-12-15)


### Bug Fixes

* check dateOffset and summary specs against outputs.files ([3127418](https://github.com/clintools/dicom-curate/commit/3127418c955833c32b8048373e4a907e65ed6426))
* don't skip a file that failed for an empty output path on the next run ([0af39e2](https://github.com/clintools/dicom-curate/commit/0af39e29e03fcad9334740971a74fa7e73f8ed85))
* fail a file with an empty output path instead of writing it ([d46439d](https://github.com/clintools/dicom-curate/commit/d46439dd8d54923bf86ac1686c3faa538ab41a36))
* ignore undefined additionalData keys when composing specs ([1d947a9](https://github.com/clintools/dicom-curate/commit/1d947a9d7ccc5f9c0361b39e621e357a09288ac5))
* reject a summary spec run with outputs.listing false ([8bd307a](https://github.com/clintools/dicom-curate/commit/8bd307a9ad68e14910f86956635c9b2bb7cd6d36))
* reject non-boolean outputs.listing and outputs.validate ([e76e037](https://github.com/clintools/dicom-curate/commit/e76e037cabbcc58ed1d4dd3078d7f21b4cfca4d2))
* return the blob for an empty path with no output target ([4a8b895](https://github.com/clintools/dicom-curate/commit/4a8b8951d4d41ca17a75e6aef81a32dea3b58b9b))
* return the listing of a file whose output is unchanged ([16cc032](https://github.com/clintools/dicom-curate/commit/16cc032f53169f0f0ab612ec586a07ab8bacec20))


### Features

* let a spec combine mapping, collect and summary output (spec 4.0) ([5cd5386](https://github.com/clintools/dicom-curate/commit/5cd5386b51e18adc24b51d8b07e9d100081e6ac3))
* merge additionalData per key when composing specs ([2423194](https://github.com/clintools/dicom-curate/commit/2423194c54411a65eb24a729ecbff0722f1c568d))
* replace the skip flags with an outputs run option ([595ae7c](https://github.com/clintools/dicom-curate/commit/595ae7c88d9e56eeec8a432d0c8f2115105e5a3c))

# [0.46.0](https://github.com/clintools/dicom-curate/compare/v0.45.0...v0.46.0) (2026-12-01)


### Features

* let callers set the stall watchdog timeout ([28041d2](https://github.com/clintools/dicom-curate/commit/28041d28946b6186eab2e6b8b3d0742749b4918a))

# [0.45.0](https://github.com/clintools/dicom-curate/compare/v0.44.0...v0.45.0) (2026-11-24)


### Bug Fixes

* report a directory lookup that runs out of retries as a read failure ([c531df7](https://github.com/clintools/dicom-curate/commit/c531df7f2b191c741ad1dd2290b2bc793620f0da))


### Features

* process only the files listed in inputPaths ([31fde82](https://github.com/clintools/dicom-curate/commit/31fde820ab282e8dfc0bacc84def9159b2bf0181))


### Performance Improvements

* share one S3 client across listed keys while the credentials hold ([0393a5c](https://github.com/clintools/dicom-curate/commit/0393a5cd63c4c47e834aac45bee06c0de850e743))

# [0.44.0](https://github.com/clintools/dicom-curate/compare/v0.43.0...v0.44.0) (2026-11-23)


### Bug Fixes

* correct the S3 pause comment and note separate credential caches ([b378f51](https://github.com/clintools/dicom-curate/commit/b378f51889aeb9c70ec856367cd920f736e0c1a1))
* pause the S3 listing under scan backpressure ([e76515f](https://github.com/clintools/dicom-curate/commit/e76515fc3c0bede188693682ed1fe564429f0b97))


### Features

* accept S3 credential providers and resolve credentials per request ([d488f2d](https://github.com/clintools/dicom-curate/commit/d488f2d2af688eaca8f8b9629b58d8036adc828b))

# [0.43.0](https://github.com/clintools/dicom-curate/compare/v0.42.4...v0.43.0) (2026-11-10)


### Bug Fixes

* stop the stall watchdog reading a suspended page as a stall ([3919011](https://github.com/clintools/dicom-curate/commit/3919011dc34a9b01c714a1c4d1b404a376794cd5))


### Features

* mark a map result whose mapping worker was lost ([5a72945](https://github.com/clintools/dicom-curate/commit/5a72945f6da0e03101bbecc1616c7eb0ffd085e0))

## [0.42.4](https://github.com/clintools/dicom-curate/compare/v0.42.3...v0.42.4) (2026-11-04)


### Bug Fixes

* do not re-encode a nested encapsulated Pixel Data ([#331](https://github.com/clintools/dicom-curate/issues/331)) ([a226916](https://github.com/clintools/dicom-curate/commit/a22691677ecb65fcd4b407aadd719ecaf7f24aad))
* parse files whose Icon Image Sequence holds Pixel Data ([feafbfb](https://github.com/clintools/dicom-curate/commit/feafbfb274e6c2a6b82d2923afd63fb5b3a4460f))

## [0.42.3](https://github.com/clintools/dicom-curate/compare/v0.42.2...v0.42.3) (2026-11-02)


### Bug Fixes

* keep counting past a directory the counter cannot list ([74dc9c3](https://github.com/clintools/dicom-curate/commit/74dc9c37231545e6a80dc73afbc05c4bc5ed5036))
* mark a scan error that names a directory ([bf57db3](https://github.com/clintools/dicom-curate/commit/bf57db326c2904ee0800d2b818a96e76bde2639a))
* retry a failed directory listing and report it, not fail the scan ([b62a022](https://github.com/clintools/dicom-curate/commit/b62a02294bea8ef7ca6005b127ebf790f2f23f16))

## [0.42.2](https://github.com/clintools/dicom-curate/compare/v0.42.1...v0.42.2) (2026-10-20)


### Bug Fixes

* discard mapping workers built for a run aborted during pool setup ([b9065ef](https://github.com/clintools/dicom-curate/commit/b9065ef8c240ae7e4dcc0132ab22e853b99a43df))
* drop mapping worker messages from a previous run ([f3d6521](https://github.com/clintools/dicom-curate/commit/f3d65214c383d58b767f254f27ed3e407875c325))

## [0.42.1](https://github.com/clintools/dicom-curate/compare/v0.42.0...v0.42.1) (2026-10-20)


### Bug Fixes

* assign inlined UMD workers to separate globals ([28f21bf](https://github.com/clintools/dicom-curate/commit/28f21bfb4b3d6ecd11fd88c6a927c8c698ddd52c))
* explain worker script load failures ([006b8c1](https://github.com/clintools/dicom-curate/commit/006b8c117bd6d536bf0ef43bf2178b85e8473c53))
* inline minified UMD workers as base64 ([19f832a](https://github.com/clintools/dicom-curate/commit/19f832a8ed06bf1f0b6402e91bf5c0523b5696c1))

# [0.42.0](https://github.com/clintools/dicom-curate/compare/v0.41.2...v0.42.0) (2026-08-23)


### Bug Fixes

* account a mapping worker reply exactly once when recovery has already run ([34bff86](https://github.com/clintools/dicom-curate/commit/34bff866640c8b72ad7b9db8e814b7df2c474d31))
* bound an explicitly requested mapping worker count ([1f87ac3](https://github.com/clintools/dicom-curate/commit/1f87ac326e322db252f595c8597dcaf7b48442f3))
* bound the loss from a re-entered dispatch failure streak ([54a71cd](https://github.com/clintools/dicom-curate/commit/54a71cd45febe40cf2a8b2b0d3e38c0d07d3b8ca))
* count a failed dispatch as mapping progress ([7de5cf8](https://github.com/clintools/dicom-curate/commit/7de5cf85e73b9a21c58531098d6f62532de3359b))
* deliver mapping worker initialisation failures and drop the failed workers from the pool ([3429f4f](https://github.com/clintools/dicom-curate/commit/3429f4f8ce987152a434bff24b832ab2b587fc82))
* end a run whose scan worker has stopped reporting ([a869ea5](https://github.com/clintools/dicom-curate/commit/a869ea566e2628b3758678d9f8e508b259782060))
* fail the run after twenty consecutive dispatch failures ([8ad7d4f](https://github.com/clintools/dicom-curate/commit/8ad7d4f800b3498f999c55188b1734934460b289))
* guard the dispatch success path against a recovered worker ([5afdead](https://github.com/clintools/dicom-curate/commit/5afdead2fd44045e4e931c6dd9514f7de9d06ae9))
* harden the mapping worker pool against dispatch and replacement races ([703783c](https://github.com/clintools/dicom-curate/commit/703783c30758eebd3b9cd4421ab68a7ca3e5a93c))
* keep the mapping pump alive through consumer and dispatch failures ([3dcfda1](https://github.com/clintools/dicom-curate/commit/3dcfda1cedfa9dbf16f980fdf4514efaade84eab))
* reject a mapping worker count below one ([d0fd5fb](https://github.com/clintools/dicom-curate/commit/d0fd5fb75d74141dde181f5d874942abee53d56f))
* reject the run when the mapping worker pool empties ([6025ea8](https://github.com/clintools/dicom-curate/commit/6025ea857579b40f1a379d3acfc00e5057ca6516))
* reject the run when the scan worker exits unexpectedly ([1a61499](https://github.com/clintools/dicom-curate/commit/1a614992956d8ee082b4317852c7b14e31eb0193))
* report mapping worker initialisation failures to the pool ([8966370](https://github.com/clintools/dicom-curate/commit/8966370b71168cf457854ecc2af7dbc0197cd47d))
* report scan worker initialisation failures instead of hanging ([6268bad](https://github.com/clintools/dicom-curate/commit/6268bad2571d5123abd0f8f40a0e95d25e0f793a))
* report scan worker initialisation failures through worker_threads ([8df618a](https://github.com/clintools/dicom-curate/commit/8df618a7f51e0fba18a9ebd47f03ef542800998d))
* require a dispatch failure streak to last before failing the run ([6618b07](https://github.com/clintools/dicom-curate/commit/6618b07754de7f867e5ba057adcf0a3cf7cee830))
* require mapping progress in the stall watchdog while mapping work is outstanding ([43aed4d](https://github.com/clintools/dicom-curate/commit/43aed4d885dfb9ec1936e3d6e65e38604a8a0777))
* set directoryScanFinished before dispatching queued files and urls ([70c41c0](https://github.com/clintools/dicom-curate/commit/70c41c084dd77eb411f3503805f03209248c71e3))
* tear down a curateMany run that ends before or during scan worker setup ([3f5a9f4](https://github.com/clintools/dicom-curate/commit/3f5a9f455ae3767c808822a87ce35e9cbd58e20d))
* throttle retries while dispatch failures are streaking ([121aa09](https://github.com/clintools/dicom-curate/commit/121aa0967d75c4fad85b99f111700ef9aa37d132))


### Features

* report scan completion on progress messages ([80020c8](https://github.com/clintools/dicom-curate/commit/80020c8d95f09761e5dc8d9d5c684638aebd481c))

## [0.41.2](https://github.com/clintools/dicom-curate/compare/v0.41.1...v0.41.2) (2026-08-17)


### Bug Fixes

* stop leaking fixture temp dirs and make the baseline prune opt-in ([189bc12](https://github.com/clintools/dicom-curate/commit/189bc1219ed3e3b58a428ae5f1e1dac1410f55f7))

## [0.41.1](https://github.com/clintools/dicom-curate/compare/v0.41.0...v0.41.1) (2026-08-13)


### Bug Fixes

* drop the dead worker core bundles from the esm build ([cb4b1a4](https://github.com/clintools/dicom-curate/commit/cb4b1a4e7b7d23a7c1693fbd55eaf84aecc969ec))

# [0.41.0](https://github.com/clintools/dicom-curate/compare/v0.40.7...v0.41.0) (2026-07-26)


### Bug Fixes

* apply default exclusions to S3 keys and match on basename ([9afef8f](https://github.com/clintools/dicom-curate/commit/9afef8fd061fc9efde27c8383cea3c9d58c31989))
* emit pre-/post-exclude anomalies on the write pass only ([e5257c5](https://github.com/clintools/dicom-curate/commit/e5257c54f1bfd15620bf1a766144d49622fa0c8e))


### Features

* expose the file meta group to spec parsers via getMetaDicom ([a68e763](https://github.com/clintools/dicom-curate/commit/a68e7639a995444fdb3c4f7e6855bf66ded0b806))

## [0.40.7](https://github.com/clintools/dicom-curate/compare/v0.40.6...v0.40.7) (2026-07-16)


### Bug Fixes

* bundle the baseline updater to fix ESM/CJS interop ([f7df232](https://github.com/clintools/dicom-curate/commit/f7df232906d3e7ef6e4f07ef9aabe454d32d504e))

## [0.40.6](https://github.com/clintools/dicom-curate/compare/v0.40.5...v0.40.6) (2026-06-30)


### Bug Fixes

* fail dts-extension fixup on unresolved specifiers ([c7d7463](https://github.com/clintools/dicom-curate/commit/c7d746381a69bea0b3db8c9a63a00672d0292cab))
* make published .d.ts resolve under NodeNext/node16 ([d246dca](https://github.com/clintools/dicom-curate/commit/d246dca6777e9e98943a853a9b027e47cebd6539)), closes [#289](https://github.com/clintools/dicom-curate/issues/289)

## [0.40.5](https://github.com/clintools/dicom-curate/compare/v0.40.4...v0.40.5) (2026-06-29)


### Bug Fixes

* prevent deadlock and unhandled rejection when ReadableStream read fails mid-parse ([a45b794](https://github.com/clintools/dicom-curate/commit/a45b794fbd607571b5060944b33b2e406217c41e))

## [0.40.4](https://github.com/clintools/dicom-curate/compare/v0.40.3...v0.40.4) (2026-06-25)


### Bug Fixes

* stream blob to FileSystemWritableFileStream to avoid 0-byte output ([a6c7383](https://github.com/clintools/dicom-curate/commit/a6c73838156660cd7a8b3bff37f6bb3842706ef7))

## [0.40.3](https://github.com/clintools/dicom-curate/compare/v0.40.2...v0.40.3) (2026-06-12)


### Bug Fixes

* keep raw file path out of read-failure error strings ([e50d149](https://github.com/clintools/dicom-curate/commit/e50d149f9c5f6977467fbaf764a74d042f1ab9c8))
* use path hash instead of filename in synthetic failure UIDs ([872f5d7](https://github.com/clintools/dicom-curate/commit/872f5d764e49c8a081205989aca4286fa3a36118))

## [0.40.2](https://github.com/clintools/dicom-curate/compare/v0.40.1...v0.40.2) (2026-06-11)


### Bug Fixes

* drop raw filename from curateOne parse-failure anomaly/error strings ([1915c6b](https://github.com/clintools/dicom-curate/commit/1915c6b84880547de1f13c0d9924d7e60afe6b37)), closes [#283](https://github.com/clintools/dicom-curate/issues/283)
* handle scan read failures gracefully instead of aborting the run ([9ece4ce](https://github.com/clintools/dicom-curate/commit/9ece4ce9deb13e4e32115c1c074f932bcc563ec4)), closes [#283](https://github.com/clintools/dicom-curate/issues/283)

## [0.40.1](https://github.com/clintools/dicom-curate/compare/v0.40.0...v0.40.1) (2026-06-02)


### Bug Fixes

* harden baseline update script and remve redundant script ([12306df](https://github.com/clintools/dicom-curate/commit/12306df962dda294bb7c4cd83d16daa4ce44f929))
* refresh baselines and fix baseline update script imports ([bc12be3](https://github.com/clintools/dicom-curate/commit/bc12be330c2eab76a29507c83be79a8e9cd9b55a))

# [0.40.0](https://github.com/clintools/dicom-curate/compare/v0.39.1...v0.40.0) (2026-06-01)


### Features

* export hashStream ([d89f87c](https://github.com/clintools/dicom-curate/commit/d89f87c2dbe6a8b2a87d28f8be5b32678f2a3df3))

## [0.39.1](https://github.com/clintools/dicom-curate/compare/v0.39.0...v0.39.1) (2026-06-01)


### Bug Fixes

* increment workersActive header resolution awaits ([4585bb8](https://github.com/clintools/dicom-curate/commit/4585bb8fe80d9f14bbb1aa7db81d9626bf1c4659))

# [0.39.0](https://github.com/clintools/dicom-curate/compare/v0.38.1...v0.39.0) (2026-05-31)


### Features

* support summary-table listing specs ([b416419](https://github.com/clintools/dicom-curate/commit/b416419e6ee6ad397209204b919cf8e0431d0611))

## [0.38.1](https://github.com/clintools/dicom-curate/compare/v0.38.0...v0.38.1) (2026-05-19)


### Bug Fixes

* cross-platform paths and defensive assertions ([82cbc9a](https://github.com/clintools/dicom-curate/commit/82cbc9ae6b35af7bd8256e59fb51effcb4a78bfd))

# [0.38.0](https://github.com/clintools/dicom-curate/compare/v0.37.0...v0.38.0) (2026-05-18)


### Bug Fixes

* biome errors ([2f33f5c](https://github.com/clintools/dicom-curate/commit/2f33f5c50ebf8f3c32124943fc98febd7a446228))


### Features

* custom uploader interface support ([d632f75](https://github.com/clintools/dicom-curate/commit/d632f75adc65457d1a9f9c07c96aa4cd52fb0357))

# [0.37.0](https://github.com/clintools/dicom-curate/compare/v0.36.0...v0.37.0) (2026-05-15)


### Bug Fixes

* stop buffering full file in dcmjs fromAsyncStream after PixelData tag ([eaf2739](https://github.com/clintools/dicom-curate/commit/eaf273936e9ed594fb680aa4d1c48fce3103d7ff))


### Features

* add memory optimizations to Node.js codepath ([34dc80f](https://github.com/clintools/dicom-curate/commit/34dc80f175a0f12570dc286770a9a77bd06eb7ef))
* adjust pixel data handling ([d9d91d1](https://github.com/clintools/dicom-curate/commit/d9d91d127210cd8b9e22346d98334d4da35f95fd))
* optimize memory usage w/ streaming & pixeldata handling ([b0dedd9](https://github.com/clintools/dicom-curate/commit/b0dedd934d45f1dd11ac0b8a84ee1111393614d1))

# [0.36.0](https://github.com/clintools/dicom-curate/compare/v0.35.0...v0.36.0) (2026-04-22)


### Features

* **s3:** add uploadPartSize option for multipart output uploads ([1bac335](https://github.com/clintools/dicom-curate/commit/1bac3351bac2b71d8eed1a132c1446336fa27364))

# [0.35.0](https://github.com/clintools/dicom-curate/compare/v0.34.0...v0.35.0) (2026-04-20)


### Features

* implement preExclude and postExclude feature in specs ([54c2c1c](https://github.com/clintools/dicom-curate/commit/54c2c1c6f626824c64e49f28cd47c014c64f4184))

# [0.34.0](https://github.com/clintools/dicom-curate/compare/v0.33.0...v0.34.0) (2026-04-10)


### Features

* add biome and config ([fa4b405](https://github.com/clintools/dicom-curate/commit/fa4b4056cc5ed230837fd6763a9c021c2cd8f24c))

# [0.33.0](https://github.com/clintools/dicom-curate/compare/v0.32.1...v0.33.0) (2026-04-01)

### Bug Fixes

- emit count messages during S3 scan for accurate progress ([fd60755](https://github.com/clintools/dicom-curate/commit/fd607554b8425d596bdf58f9ab64aa762157e1e9))

### Features

- parallel counter for accurate progress reporting ([#251](https://github.com/clintools/dicom-curate/issues/251)) ([ebf284f](https://github.com/clintools/dicom-curate/commit/ebf284f8fec6659d0901c20b2ca01945e2ff2594)), closes [#245](https://github.com/clintools/dicom-curate/issues/245) [#247](https://github.com/clintools/dicom-curate/issues/247)

## [0.32.1](https://github.com/clintools/dicom-curate/compare/v0.32.0...v0.32.1) (2026-03-31)

### Bug Fixes

- emit periodic count messages in normal feeding mode ([#247](https://github.com/clintools/dicom-curate/issues/247)) ([155a6e1](https://github.com/clintools/dicom-curate/commit/155a6e19eb9a6cfd538933affdf881102f540330))

# [0.32.0](https://github.com/clintools/dicom-curate/compare/v0.31.0...v0.32.0) (2026-03-31)

### Features

- separate upload errors from DICOM validation errors in TMapResults ([1a9319b](https://github.com/clintools/dicom-curate/commit/1a9319ba5483db74280517a5308e61b225c22bf1))

# [0.31.0](https://github.com/clintools/dicom-curate/compare/v0.30.0...v0.31.0) (2026-03-28)

### Features

- decouple file counting from backpressure for accurate progress ([e0cafdd](https://github.com/clintools/dicom-curate/commit/e0cafdd232f9fb048c3f3be6fb52e2fcca2dbf85))

# [0.30.0](https://github.com/clintools/dicom-curate/compare/v0.29.0...v0.30.0) (2026-03-28)

### Features

- add AbortSignal support to curateMany ([4ee688d](https://github.com/clintools/dicom-curate/commit/4ee688d815dbfe25117d8b0f8645d0c48b580a58))

# [0.29.0](https://github.com/clintools/dicom-curate/compare/v0.28.1...v0.29.0) (2026-03-27)

### Features

- include postMappedHash in noMapResult and capture upload ETag ([e54aec2](https://github.com/clintools/dicom-curate/commit/e54aec298e42ef44a81dd10c7fd89646211710ff))

## [0.28.1](https://github.com/clintools/dicom-curate/compare/v0.28.0...v0.28.1) (2026-03-26)

### Performance Improvements

- keep fileInfoIndex on main thread, eliminate per-worker copies ([4658cce](https://github.com/clintools/dicom-curate/commit/4658cce5d58fb89ccb4407a1c0a862ab1f207ca1))

# [0.28.0](https://github.com/clintools/dicom-curate/compare/v0.27.0...v0.28.0) (2026-03-26)

### Features

- add aws-s3-etag-2025 hash method for S3 multipart ETag compatibility ([99b48f2](https://github.com/clintools/dicom-curate/commit/99b48f23a47ff1b4d229f2f19767bb04f5cfb685))

# [0.27.0](https://github.com/clintools/dicom-curate/compare/v0.26.2...v0.27.0) (2026-03-26)

### Bug Fixes

- add backpressure on scan-to-process pipeline ([b34fbcd](https://github.com/clintools/dicom-curate/commit/b34fbcd7171e53f1e79c01c75bb7e06e788e63e8)), closes [hi#water](https://github.com/hi/issues/water)
- change default hashMethod from crc64 to md5 for S3 ETag compatibility ([b300d35](https://github.com/clintools/dicom-curate/commit/b300d351927bd9a9e5bfc4dedf21ac30cf1d0d3b))
- make default worker count cross-platform (browser + Node.js) ([938be8d](https://github.com/clintools/dicom-curate/commit/938be8d6d29dc848b4e0b3d33cddbdebccc35a52))
- release fileArrayBuffer earlier to allow GC during upload ([e0e1d06](https://github.com/clintools/dicom-curate/commit/e0e1d06f7d81169e1df8f30ebb1ba3d5e466c190))
- remove unconditional mappedBlob creation, use modifiedArrayBuffer for uploads ([9b6c85a](https://github.com/clintools/dicom-curate/commit/9b6c85a54594f2c937a1db785e1258d46ae1bf94)), closes [#235](https://github.com/clintools/dicom-curate/issues/235)

### Features

- add configurable workerCount option with capped default ([9f1b998](https://github.com/clintools/dicom-curate/commit/9f1b99826c4cfd556a7c32208457d29211eac99d)), closes [hi#core-count](https://github.com/hi/issues/core-count)

## [0.26.2](https://github.com/clintools/dicom-curate/compare/v0.26.1...v0.26.2) (2026-03-23)

### Bug Fixes

- add retry with exponential backoff for HTTP uploads ([2535713](https://github.com/clintools/dicom-curate/commit/25357131811c93eac8181dd1740e314d36d3db10)), closes [#233](https://github.com/clintools/dicom-curate/issues/233)

## [0.26.1](https://github.com/clintools/dicom-curate/compare/v0.26.0...v0.26.1) (2026-03-23)

### Bug Fixes

- apply cleanup from code review ([0be66c1](https://github.com/clintools/dicom-curate/commit/0be66c17535413bedfa44dd4633ebafc7d18236b))
- handle mapping worker crashes to prevent curateMany hanging ([ea623f1](https://github.com/clintools/dicom-curate/commit/ea623f184c6ef8b45efaf1e5b9112377cb064aa9))

# [0.26.0](https://github.com/clintools/dicom-curate/compare/v0.25.0...v0.26.0) (2026-03-23)

### Features

- preserve original DICOM bytes when spec produces no header changes ([f99dbe5](https://github.com/clintools/dicom-curate/commit/f99dbe57aad335faf3b538912c10e8c8bbdf6933))

# [0.25.0](https://github.com/clintools/dicom-curate/compare/v0.24.0...v0.25.0) (2026-03-19)

### Features

- expose hash() function from package, extend HPValue type ([0db9abd](https://github.com/clintools/dicom-curate/commit/0db9abd032b252ba6358d8ac56c4da92c2f813eb))

# [0.24.0](https://github.com/clintools/dicom-curate/compare/v0.23.1...v0.24.0) (2026-03-14)

### Bug Fixes

- handle unexpected files during scanning ([c6c4a3b](https://github.com/clintools/dicom-curate/commit/c6c4a3b9e5d783c61c0c1d9a236b55a908e93dd2))

### Features

- support 'none' specification ([#188](https://github.com/clintools/dicom-curate/issues/188)) ([7d28c41](https://github.com/clintools/dicom-curate/commit/7d28c4116e670695082093d07e2e5b3409cd3fe3))

## [0.23.1](https://github.com/clintools/dicom-curate/compare/v0.23.0...v0.23.1) (2026-03-13)

### Bug Fixes

- make skipModifications work consistently when skipWrite is false ([#225](https://github.com/clintools/dicom-curate/issues/225)) ([13d0ff1](https://github.com/clintools/dicom-curate/commit/13d0ff1357cd3739dad07d78c8802b5e62e8e93c))

# [0.23.0](https://github.com/clintools/dicom-curate/compare/v0.22.1...v0.23.0) (2026-03-12)

### Bug Fixes

- **s3:** manage file index iteration ([37f61da](https://github.com/clintools/dicom-curate/commit/37f61da8bbae5a6b4360909706ef5ed7c5efd140))
- trailing try artefact from rebase ([24efdc3](https://github.com/clintools/dicom-curate/commit/24efdc3dcec7c1640e1854b3ff827275cc1ac7e4))

### Features

- add modality prefix to filenames ([6b841a4](https://github.com/clintools/dicom-curate/commit/6b841a4b05823ea53dc237c4a92ce46ce63ab84f))
- defend against output file naming collisions ([40462ca](https://github.com/clintools/dicom-curate/commit/40462caa4a0b6d99044da8d717ed6308a3b43233))
- remove use of fileIndex for output names in favour of instance uiid ([1093d69](https://github.com/clintools/dicom-curate/commit/1093d69de5895210be43d95cea69b1ed304a96c7))

## [0.22.1](https://github.com/clintools/dicom-curate/compare/v0.22.0...v0.22.1) (2026-03-06)

### Bug Fixes

- correctly concat mapped output path if outputTarget.s3.prefix has no trailing slash ([acffd3a](https://github.com/clintools/dicom-curate/commit/acffd3acd80f97832f98709704c1fb391977f5a6))

# [0.22.0](https://github.com/clintools/dicom-curate/compare/v0.21.0...v0.22.0) (2026-03-06)

### Features

- add excludedPathGlobs option to filter files by path during scanning ([5e064f2](https://github.com/clintools/dicom-curate/commit/5e064f2996599555d1c9090c2584430311b4b603))

# [0.21.0](https://github.com/clintools/dicom-curate/compare/v0.20.2...v0.21.0) (2026-02-27)

### Features

- add generic CLI support ([f384202](https://github.com/clintools/dicom-curate/commit/f3842024faf7bb4165c0002315b14b161df7bfe0))

## [0.20.2](https://github.com/clintools/dicom-curate/compare/v0.20.1...v0.20.2) (2026-02-18)

### Performance Improvements

- read only 4 bytes for DICOM signature check in Node scanner ([0118264](https://github.com/clintools/dicom-curate/commit/01182640059388b69931645cb4c8acac5e86abcd))

## [0.20.1](https://github.com/clintools/dicom-curate/compare/v0.20.0...v0.20.1) (2026-02-18)

### Bug Fixes

- handle scan worker errors to prevent pipeline deadlock ([229f2ae](https://github.com/clintools/dicom-curate/commit/229f2ae3e9251b62ab11b4c7990d3c0a5d71420f))
- pass mapping errors back to progress callback ([b9b4087](https://github.com/clintools/dicom-curate/commit/b9b40875d501121375c0a04bd2548ce6904f0e44))

# [0.20.0](https://github.com/clintools/dicom-curate/compare/v0.19.0...v0.20.0) (2026-02-10)

### Features

- update repository config in package json for oidc releases ([#208](https://github.com/clintools/dicom-curate/issues/208)) ([46a7af5](https://github.com/clintools/dicom-curate/commit/46a7af5b184abdef432fb7796c7463bff4263257))

# [0.19.0](https://github.com/clintools/dicom-curate/compare/v0.18.0...v0.19.0) (2026-02-10)

### Features

- trigger semantic-release ([8ed3845](https://github.com/clintools/dicom-curate/commit/8ed3845ac026f4c24a312be4c0c6731c936a4be5))

# [0.18.0](https://github.com/clintools/dicom-curate/compare/v0.17.0...v0.18.0) (2026-02-10)

### Features

- lint files and trigger release ([ea0351a](https://github.com/clintools/dicom-curate/commit/ea0351a6443879ec88898baf72d5861f7be4ccb6))

# [0.17.0](https://github.com/clintools/dicom-curate/compare/v0.16.1...v0.17.0) (2026-02-10)

### Features

- add support for nested path access in getDicom ([0629d2a](https://github.com/clintools/dicom-curate/commit/0629d2ae84504516a642b223fa02da4a1c31fb8f))

## [0.16.1](https://github.com/bebbi/dicom-curate/compare/v0.16.0...v0.16.1) (2025-12-09)

### Bug Fixes

- provide correct outputFilePath for skipped files ([14aa187](https://github.com/bebbi/dicom-curate/commit/14aa1872a41ba085a5bbf95346975d3196bacfc7))

# [0.16.0](https://github.com/bebbi/dicom-curate/compare/v0.15.1...v0.16.0) (2025-12-04)

### Features

- allow THTTPHeaderProvider to be async ([1391081](https://github.com/bebbi/dicom-curate/commit/1391081b54ff3f5e2306baa9051430b7f7c10195))

## [0.15.1](https://github.com/bebbi/dicom-curate/compare/v0.15.0...v0.15.1) (2025-12-04)

### Bug Fixes

- replace iso8601-duration toSeconds date arithmetic with native js date calcs ([ce1ad51](https://github.com/bebbi/dicom-curate/commit/ce1ad517687ebf82c731f5cc451b72d2ef75216e))
- use THashMethod type in OrganizeOptions ([b951054](https://github.com/bebbi/dicom-curate/commit/b951054d6540dacb1af931c618a5961b8386b738))

# [0.15.0](https://github.com/bebbi/dicom-curate/compare/v0.14.1...v0.15.0) (2025-11-29)

### Features

- add support for S3 bucket input and output ([1cb82a7](https://github.com/bebbi/dicom-curate/commit/1cb82a70208ca6ae4171c998110681352b0b0308))

## [0.14.1](https://github.com/bebbi/dicom-curate/compare/v0.14.0...v0.14.1) (2025-11-26)

### Bug Fixes

- mantain transferSyntaxUID to avoid corrupted images ([32bfcb6](https://github.com/bebbi/dicom-curate/commit/32bfcb613716ba2d2d90e1b724e351c09cb70d95))

# [0.14.0](https://github.com/bebbi/dicom-curate/compare/v0.13.0...v0.14.0) (2025-11-25)

### Features

- add the option to request HTTP headers dynamically before use ([bdc4af7](https://github.com/bebbi/dicom-curate/commit/bdc4af7e53481069149a27152227b7ad9da365ee))
- do calculate preMappedHash even if we didn't get one to compare it against ([921a4be](https://github.com/bebbi/dicom-curate/commit/921a4beb040552ea7ad65298430cb019c412869a))
- extend README, clean up code and support adding any HTTP header ([b68fb87](https://github.com/bebbi/dicom-curate/commit/b68fb87ac429ae6be487e24913391d38667fea1f))
- have the output filenames prefixed with OUTPUT_FILE_PREFIX in provided file info ([2c831a7](https://github.com/bebbi/dicom-curate/commit/2c831a76dbbb8a705b894f5a234cff312397e9fb))
- implement a first pass at rsync mode with upload to url ([2abcc50](https://github.com/bebbi/dicom-curate/commit/2abcc503dbe343cde59eac13760f39ee233952a6))
- support http input for curation ([da757b7](https://github.com/bebbi/dicom-curate/commit/da757b774f1133ea1df53b3044d15d94edda621b))
- support only having postMappedHash+using target file name in previous file info ([6d3db60](https://github.com/bebbi/dicom-curate/commit/6d3db604bb2d9306365fb9707e1e348324866cf1))

# [0.13.0](https://github.com/bebbi/dicom-curate/compare/v0.12.0...v0.13.0) (2025-11-20)

### Features

- add option to stop collecting TMapResults ([b3bcff2](https://github.com/bebbi/dicom-curate/commit/b3bcff262872eae812838a6235211f80df3e0b58))

# [0.12.0](https://github.com/bebbi/dicom-curate/compare/v0.11.0...v0.12.0) (2025-11-11)

### Features

- ensure patient birth/death date in alt calendar is also protected ([aa64bbe](https://github.com/bebbi/dicom-curate/commit/aa64bbead87323a097b9a64b3080f13eb608b47c))
- manual review and extension of attributes to protect that are not in PS3.15E1.1 ([b47dc7e](https://github.com/bebbi/dicom-curate/commit/b47dc7ee40e9ff809a7100ba43996a90dd6b82b1))

# [0.11.0](https://github.com/bebbi/dicom-curate/compare/v0.10.1...v0.11.0) (2025-11-03)

### Bug Fixes

- fix 'pnpm test' with @noble/hashes ([2943fe4](https://github.com/bebbi/dicom-curate/commit/2943fe43203aa6cdf08982a529075ee64ccc3a34))

### Features

- enable use in Node.JS CJS applications ([38004bf](https://github.com/bebbi/dicom-curate/commit/38004bf4f7b4ed471a5f0902e4d91bf0e30cbbaf))

## [0.10.1](https://github.com/bebbi/dicom-curate/compare/v0.10.0...v0.10.1) (2025-10-30)

### Bug Fixes

- remove retainUidsOption Off completely from the README ([61bf82c](https://github.com/bebbi/dicom-curate/commit/61bf82c8dda94437c1f591e18a98f9e520624038)), closes [#161](https://github.com/bebbi/dicom-curate/issues/161)

# [0.10.0](https://github.com/bebbi/dicom-curate/compare/v0.9.0...v0.10.0) (2025-10-27)

### Features

- handle worker files in UMD build ([43bcf28](https://github.com/bebbi/dicom-curate/commit/43bcf2862eb9605d01101d6855a64b25c49ac073))
- node.js environment support ([9c39240](https://github.com/bebbi/dicom-curate/commit/9c3924009b89fb7011832b93f5adb6269e4fe3c0))

# [0.9.0](https://github.com/bebbi/dicom-curate/compare/v0.8.5...v0.9.0) (2025-10-23)

### Features

- reset scanAnomalies for all input types ([baf945c](https://github.com/bebbi/dicom-curate/commit/baf945c79d19b7b46d6ac7c2bbdaa06ba1ae0246))

## [0.8.5](https://github.com/bebbi/dicom-curate/compare/v0.8.4...v0.8.5) (2025-10-21)

### Bug Fixes

- remove also the remaining caching ([6a9076b](https://github.com/bebbi/dicom-curate/commit/6a9076b6c671ead46dad86896f2c2df5e786eff0))
- remove uid cache due to issues with multiple workers ([d1f1a2e](https://github.com/bebbi/dicom-curate/commit/d1f1a2e70fb4761b1b54657e4d6e2c9c07bbc596))
- remove unique file name check/cache ([0e06103](https://github.com/bebbi/dicom-curate/commit/0e06103bf49b9e4b1af561dcfeaccc6fb103ffca))

## [0.8.4](https://github.com/bebbi/dicom-curate/compare/v0.8.3...v0.8.4) (2025-10-21)

### Bug Fixes

- update release and ci pipelines to include typecheck and lint steps ([ab20cd6](https://github.com/bebbi/dicom-curate/commit/ab20cd61673727f554439d5f8b9e5867ff80d60a))

## [0.8.3](https://github.com/bebbi/dicom-curate/compare/v0.8.2...v0.8.3) (2025-10-20)

### Bug Fixes

- prevent global state mutation in composeSpecs causing stack overflow ([ae8f909](https://github.com/bebbi/dicom-curate/commit/ae8f909488daf248cafef7fe95f3250bd038217a))
- resolve CD linting errors in composeSpecs tests ([819824d](https://github.com/bebbi/dicom-curate/commit/819824d341c8f0e200ff4a4b88017e332339a5d1))

## [0.8.2](https://github.com/bebbi/dicom-curate/compare/v0.8.1...v0.8.2) (2025-09-17)

### Bug Fixes

- add missing conditionals in collectMappings to safely call getMappings ([15bde4f](https://github.com/bebbi/dicom-curate/commit/15bde4f880edb064d34c71a1472f052b00b9f571))

## [0.8.1](https://github.com/bebbi/dicom-curate/compare/v0.8.0...v0.8.1) (2025-09-16)

### Bug Fixes

- fix sample composite spec hostProps context availability ([b537a34](https://github.com/bebbi/dicom-curate/commit/b537a34a3af6c70eb1d082192daa6ea6dcff01fb))

# [0.8.0](https://github.com/bebbi/dicom-curate/compare/v0.7.1...v0.8.0) (2025-09-16)

### Bug Fixes

- exclude RegExp objects from deep merging ([49729f7](https://github.com/bebbi/dicom-curate/commit/49729f7e4048491af6abea79a538893aea7025fa))
- handle empty cleanDescriptorsExceptions arrays for backwards compatibility ([ac943cd](https://github.com/bebbi/dicom-curate/commit/ac943cdd2e0fb2282b9a339d202f1b26d1e0fcf3))
- preserve composeSpecs arrays before spread operation ([412d9b3](https://github.com/bebbi/dicom-curate/commit/412d9b3bc43506e718b0e248101ceac0fd8743a4))

### Features

- add composite spec draft ([1fc5f16](https://github.com/bebbi/dicom-curate/commit/1fc5f1623e44318ed54f3f585daf9d33c477926c))
- add explicit reset support to cleanDescriptorsExceptions ([d751048](https://github.com/bebbi/dicom-curate/commit/d751048ddbeb0fd030f87f0f94cc9c8e7f6774ff))
- export composeSpecs and SpecPart type ([7fb5664](https://github.com/bebbi/dicom-curate/commit/7fb566423896c8c882d9067ded7c06c443be1241))

### Reverts

- Revert "fix: handle empty cleanDescriptorsExceptions arrays for backwards compatibility" ([dad53e2](https://github.com/bebbi/dicom-curate/commit/dad53e2d1f6b141f01d0c37d02ad0d7d7ec966c3))

## [0.7.1](https://github.com/bebbi/dicom-curate/compare/v0.7.0...v0.7.1) (2025-09-09)

### Bug Fixes

- add missing conditional ([dd09a01](https://github.com/bebbi/dicom-curate/commit/dd09a01cb4cb76838a34324ec85b1473bd4df521))
- resolve warning around missing case statement braces ([88b0910](https://github.com/bebbi/dicom-curate/commit/88b091082f188d45167db89948ea67ad4502dbc4))

# [0.7.0](https://github.com/bebbi/dicom-curate/compare/v0.6.1...v0.7.0) (2025-09-02)

### Bug Fixes

- correct wrongly spelled DICOM names (e.g. 'PatientsWeight' is corrected to 'PatientWeight') ([fb4e6a4](https://github.com/bebbi/dicom-curate/commit/fb4e6a4ac0fd185b7cc921bd855295037da7ace7))

### Features

- simplify TCurationSpecification ([40602ec](https://github.com/bebbi/dicom-curate/commit/40602ecd5e2d4c53e26b16c08d66b6cb0acc83a9))

## [0.6.1](https://github.com/bebbi/dicom-curate/compare/v0.6.0...v0.6.1) (2025-09-02)

### Bug Fixes

- add correct block scope for case statements ([cebdd9e](https://github.com/bebbi/dicom-curate/commit/cebdd9ef8c91c2b425187458ff36beb0630d7f12))

# [0.6.0](https://github.com/bebbi/dicom-curate/compare/v0.5.1...v0.6.0) (2025-09-01)

### Features

- handle DICOM files with VR length violations ([d0a23fd](https://github.com/bebbi/dicom-curate/commit/d0a23fd707fe9a9aa1a846d99d458d415085c777))

## [0.5.1](https://github.com/bebbi/dicom-curate/compare/v0.5.0...v0.5.1) (2025-08-29)

### Bug Fixes

- add no-verify to internal (CI) semantic-release commits ([6cd4887](https://github.com/bebbi/dicom-curate/commit/6cd4887eef27629fba608a0afba7fab95f4fe027))
- disable husky in release pipeline ([f1403b4](https://github.com/bebbi/dicom-curate/commit/f1403b4cad4d6f1b7279968ed0c1bcee4b140e26))
- get semantic-release going again ([be190d7](https://github.com/bebbi/dicom-curate/commit/be190d7e17396e1a4891333151485961edac717c))
- make esbuild (ESM) output equivalent with bebbiscript versions ([af98589](https://github.com/bebbi/dicom-curate/commit/af985892538ee01c9dc4518b5d40abf571a2e549))

# [0.5.0](https://github.com/bebbi/dicom-curate/compare/v0.4.1...v0.5.0) (2025-08-21)

### Features

- add file-exclusions to anomalies array in mapresults ([8ac59d6](https://github.com/bebbi/dicom-curate/commit/8ac59d601c05ca93a0bc2cd208e8d9030deae788))
- implement file-exclusion logic into scanDirectoryWorker and specifications ([b9a3552](https://github.com/bebbi/dicom-curate/commit/b9a3552a158a1b931a4b0b42b5af3952415e3f55))

## [0.4.1](https://github.com/bebbi/dicom-curate/compare/v0.4.0...v0.4.1) (2025-08-13)

### Bug Fixes

- handle nested private tags and temporal offsets with leading/trailing whitespace ([1783214](https://github.com/bebbi/dicom-curate/commit/178321492963dd0eaa6165fc0a882c188576415d))

# [0.4.0](https://github.com/bebbi/dicom-curate/compare/v0.3.0...v0.4.0) (2025-07-27)

### Features

- default outputFilePathComponents are not relying original instance UIDs ([a2fc7cf](https://github.com/bebbi/dicom-curate/commit/a2fc7cf2c3e6a8a121be00396bb6e88390516e14))
- parser exposes the protectUid function to protect instance uids ([32efaa6](https://github.com/bebbi/dicom-curate/commit/32efaa6fe4bc1992ea039ac19f7a9c347931603f))
- scan directory worker passes the sequence number of the file to process within the directory ([4e65a45](https://github.com/bebbi/dicom-curate/commit/4e65a45e5569b7ae9c66d6f53584cfda0d142d55))

# [0.3.0](https://github.com/bebbi/dicom-curate/compare/v0.2.0...v0.3.0) (2025-07-16)

### Features

- `curateMany` returns a promise that resolves when all is done ([0d97606](https://github.com/bebbi/dicom-curate/commit/0d9760673649d2addce8c1bdab5ab85e8ea2d690))
- `onProgress` is called when job is done with a response of `done` and the `mapResultsList` ([a343261](https://github.com/bebbi/dicom-curate/commit/a343261f63eb41f8c0601969a50296332d730891))

# [0.2.0](https://github.com/bebbi/dicom-curate/compare/v0.1.2...v0.2.0) (2025-07-03)

### Features

- add UMD build output using Rollup ([6fdaeb5](https://github.com/bebbi/dicom-curate/commit/6fdaeb542a122ca8bc28b43ef54ca28e04ca675e))

## [0.1.2](https://github.com/bebbi/dicom-curate/compare/v0.1.1...v0.1.2) (2025-06-07)

### Bug Fixes

- add build step to npm publish ([7e624be](https://github.com/bebbi/dicom-curate/commit/7e624be5efd1bfc797c6e25b15291bf133b3a081))

## [0.1.1](https://github.com/bebbi/dicom-curate/compare/v0.1.0...v0.1.1) (2025-06-07)

### Bug Fixes

- add debug log ([0894383](https://github.com/bebbi/dicom-curate/commit/08943833e90369805ba513e9a4fa7138a0cab90c))
- do release workflow as a registered app circumvents branch protection ([ac4cbe7](https://github.com/bebbi/dicom-curate/commit/ac4cbe7c2b99a1e6949616c43185f7aab36a3199))
- permissions in action, assign identity ([047ba67](https://github.com/bebbi/dicom-curate/commit/047ba67eda2cbfafcf2a8e0e8d055f6dfb7e5574))
