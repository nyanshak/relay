// Pinned MLX exports. LFS files use SHA-256; small Git blobs use their Git SHA-1.
export interface MlxVoiceOffer {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly repo: string;
  readonly revision: string;
  readonly modelType: string;
  readonly files: readonly (readonly [name: string, bytes: number, digest: string])[];
}

export const mlxVoiceOffers: readonly MlxVoiceOffer[] = [
  {
    id: "nemotron-3.5-transcribe",
    label: "Nemotron 3.5 Transcribe (30B-A4B, 4-bit)",
    description: "Multilingual · ~19.3 GB · high memory use",
    repo: "nativ-community/Nemotron-3.5-Transcribe-30B-A4B-EA-4bit",
    modelType: "nemotron_transcribe",
    revision: "c47153ca2ce4024d43e216b81e6db4f67b886545",
    files: [
      ["config.json", 15115, "ef7f518a2d928d5f864fb5d2066e17dee04065aa"],
      ["generation_config.json", 56, "23bf5c1fb0ae8cde04a9b6486da5261a1aa6f5f1"],
      [
        "model-00001-of-00004.safetensors",
        5122763825,
        "72737e0960410385d7f6d92a4d07531a6fd7affee8336e8358289424c1fde9a9",
      ],
      [
        "model-00002-of-00004.safetensors",
        5296388939,
        "8de12b1043c12b97088b2232349db22b1c5667cf02af5b4ea03237c6726fddd0",
      ],
      [
        "model-00003-of-00004.safetensors",
        5296388917,
        "9a44be756a7301e797013d133d9d32b11af1675b41fc8415a62f6e90c71f9951",
      ],
      [
        "model-00004-of-00004.safetensors",
        3543096893,
        "bc90f06481c4f855be9f56f86a99beff2396b368d59591972fd40079d01cd258",
      ],
      ["model.safetensors.index.json", 161810, "93cd5a75c3231b3c7ab99c75ccbeb2df33874e8a"],
      ["tokenizer.json", 17078144, "d071004cb4450d3aa31f87aab979cd09ffc99c4e709e6cf72c324346cd948d0d"],
      ["tokenizer_config.json", 10673, "7a58f5a313095846311c0c88dab8664a6657062e"],
    ],
  },
  {
    id: "qwen3-asr",
    label: "Qwen3-ASR (0.6B, 8-bit)",
    description: "Multilingual · ~1.0 GB",
    repo: "mlx-community/Qwen3-ASR-0.6B-8bit",
    modelType: "qwen3_asr",
    revision: "89e96d92ba34aca20b3e29fb10cc284097d1219f",
    files: [
      ["chat_template.json", 1161, "c44736493efd71ec96218cc626904698cdb13235"],
      ["config.json", 7187, "845f0d3848c5240a7eee9e1676cbe241c1b92585"],
      ["generation_config.json", 142, "7382a4d347c0a865b76bb1b8277f66a5ac312854"],
      ["merges.txt", 1671853, "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7"],
      ["model.safetensors", 1006229426, "b5bfe4abc1b4c6e58b633096682ec2b6297298add1527119936107d211adf0e8"],
      ["model.safetensors.index.json", 71815, "19ddb6277777ec48662d9942f1191d8795308bfd"],
      ["preprocessor_config.json", 330, "8f7f07346466d5d494ec0d4969d1c3d0190eed72"],
      ["tokenizer_config.json", 12487, "b93109843922a40c6654c5449d3bf95372267c66"],
      ["vocab.json", 2776833, "4783fe10ac3adce15ac8f358ef5462739852c569"],
    ],
  },
  {
    id: "nemotron-streaming",
    label: "Nemotron Speech Streaming (0.6B, 8-bit)",
    description: "English · ~890 MB",
    repo: "animaslabs/nemotron-speech-streaming-en-0.6b-mlx-8bit",
    modelType: "nemotron_asr",
    revision: "e226e5999c22a07a77bac5b02c7ca9578fe773ec",
    files: [
      ["config.json", 15011, "c4659d3d94370d84d4dd66a3759d5c008eb7184a"],
      ["model.safetensors", 885693898, "5a3f8e4c4bad4a2361ba58b0a873b7bcf7122a808dfa61a39b8f398b322108c4"],
      ["tokenizer.model", 251056, "07d4e5a63840a53ab2d4d106d2874768143fb3fbdd47938b3910d2da05bfb0a9"],
      ["vocab.txt", 4929, "eddad8da833a81317ede5c84e799844e3e3342cd"],
    ],
  },
  {
    id: "voxtral-realtime",
    label: "Voxtral Mini Realtime (4B, 4-bit)",
    description: "Multilingual · ~3.2 GB",
    repo: "mlx-community/Voxtral-Mini-4B-Realtime-2602-4bit",
    modelType: "voxtral_realtime",
    revision: "fdebf7b2af834a1db4b8a3c99ab7480b333adf9e",
    files: [
      ["config.json", 1513, "371b97fa60c11a986ea1bb5253b1f31e19c463ed"],
      ["model.safetensors", 3133798126, "6f59b425d8a1ceb2de795454558be63937cf75b59f9c9bc77accd85aaf32af05"],
      ["model.safetensors.index.json", 118632, "7c88dc6f3a15b0fe441a857b5200a4347920d77f"],
      ["tekken.json", 14910348, "8434af1d39eba99f0ef46cf1450bf1a63fa941a26933a1ef5dbbf4adf0d00e44"],
    ],
  },
];
