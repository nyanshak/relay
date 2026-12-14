// Pinned MLX exports. LFS files use SHA-256; small Git blobs use their Git SHA-1.
export type MlxGenerateOptions = Readonly<Record<string, string | number | boolean>>;

export interface MlxVoiceOffer {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly repo: string;
  readonly subdir?: string;
  readonly revision: string;
  readonly modelType: string;
  readonly generateOptions?: MlxGenerateOptions;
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
    label: "Nemotron 3.5 ASR Streaming (0.6B, 8-bit)",
    description: "Multilingual (32+ locales) · ~760 MB",
    repo: "mlx-community/nemotron-3.5-asr-streaming-0.6b-8bit",
    modelType: "nemotron_asr",
    revision: "7279359e4481b5e9e185a318bd618e429c6d86cd",
    files: [
      ["config.json", 159605, "3acd1f4328b1e0207b61b62f33252f7192f98923"],
      ["model.safetensors", 755598923, "a64a4da048e7d28dde4cd4ff61ce59308a63314bb5563e73e06c24aae50ea941"],
      ["tokenizer.model", 406554, "ce3895e40806f02a26c3a225161b96ef682d6c0054bae32a245dec4258d7d291"],
      ["vocab.txt", 78294, "1a57cbb1f31251413547ebb48441a6d186cd7a59"],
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
  {
    id: "oruk-fourier-2b",
    label: "Oruk Fourier 2B (8-bit)",
    description: "English · ~2.5 GB · CC BY-NC 4.0",
    repo: "oruk/oruk-fourier-2b",
    subdir: "mlx/8bit",
    modelType: "qwen3_asr",
    revision: "f6380e78e53e25c29f011548dcb86fee7548e10a",
    generateOptions: { language: "English" },
    files: [
      ["chat_template.jinja", 1434, "491fff331513a97316daf53591c7b9b9da53ef8c"],
      ["config.json", 3164, "77f94660150f1e3a09fff77b09472ff398d06ae4"],
      ["generation_config.json", 836102, "d51efe6e80f0aba7764bf9fae8a69fbdf630fe3e"],
      ["merges.txt", 1671853, "31349551d90c7606f325fe0f11bbb8bd5fa0d7c7"],
      ["model.safetensors", 2463307581, "ab25802465c25acb787979c56e1907dd6bec1c9f592c1e9cb03e11d060b2d0f7"],
      ["model.safetensors.index.json", 78928, "db07420edc029882c4c46790235a8fbc0b69af26"],
      ["processor_config.json", 487, "a07dff48032bed341260501d6688036c6fd7f3ef"],
      ["tokenizer.json", 11429377, "bd2a97b55c8f7f9c328c73ee9b9178771037e9f566dfca8e238a063d41cbac92"],
      ["tokenizer_config.json", 1446, "20d42a5b0d83062e93aec7c2531a3e73556441a6"],
      ["vocab.json", 3080118, "b652c7b6bd1d8aa087a3b0d1c6d2af3cd8a08b17"],
    ],
  },
  {
    id: "thewhisper-large-v3-turbo",
    label: "TheWhisper Large v3 Turbo (8-bit)",
    description: "Multilingual · ~870 MB",
    repo: "enconvo/thewhisper-large-v3-turbo-8bit-mlx",
    modelType: "whisper",
    revision: "7f32519e6f6ffb9314426ee3c8efc2557dad94b9",
    generateOptions: { temperature: 0 },
    files: [
      ["added_tokens.json", 34648, "1b33526d33aaa60d79f78ae8651dae50b730185a"],
      ["config.json", 307, "1e2cf75b11153348499dd9fec9002bea450b246e"],
      ["generation_config.json", 2851, "b1bed2d1c7229df82f46ec848513e644a243dc9f"],
      ["merges.txt", 495736, "335f67b96a65eb16f2318d5c9f583b80232ea2e9"],
      ["normalizer.json", 52666, "dd6ae819ad738ac1a546e9f9282ef325c33b9ea0"],
      ["preprocessor_config.json", 357, "3f567c1115178e9fd2e1ef818dca934e22ca0c85"],
      ["special_tokens_map.json", 2186, "312bc106291bb51bf2cc1648df070bef963a0639"],
      ["tokenizer.json", 2484647, "81c2d0b895bfc23f7cd408f4b34698309900ca6d"],
      ["tokenizer_config.json", 282873, "5bff1ae6346582c59a1999bb0e1784b6642540b4"],
      ["vocab.json", 1038409, "17469d12c2a51cef06aa9c806d79dcf862e963cc"],
      ["weights.safetensors", 863658975, "b6fe560a43e88664e54cc7b7ec47e14fea1b035eabbef09875ed18f26bfd5408"],
    ],
  },
  {
    id: "cohere-transcribe-2.0-nano",
    label: "Cohere Transcribe 2 Nano (450M, 8-bit)",
    description: "Multilingual · ~570 MB",
    repo: "mlx-community/cohere-transcribe-2.0-nano-8bit",
    modelType: "cohere_asr_v2",
    revision: "a672c2ff33b580749bd81473b4526a1a0b021e9f",
    generateOptions: { language: "en", transcript_mode: "clean" },
    files: [
      ["chat_template.jinja", 1921, "b0fb6e41154d035db76b0950b88a1be13495c64a"],
      ["config.json", 2422, "477b6b873626429b09b7a61a57026bacdb824879"],
      ["generation_config.json", 250, "42c2b9b1b90418714b53765425d19b6ebef69ede"],
      ["model.safetensors", 564756357, "f2f6c7d47702ff49b4b17d94f1876d92e136d6abfd74cc2364ddf0769764790f"],
      ["model.safetensors.index.json", 121012, "8470934bcc027f6bdd2649b41f49b47b53942cb7"],
      ["processor_config.json", 1187, "4a1748576c0244f653a3ca291a5f387b19f66460"],
      ["special_tokens_map.json", 4086, "33344ee8224d3570e8cb99f7325e278a89139929"],
      ["tokenizer.json", 1816684, "16371a71ddd4380f565fff11ee3faed9a746fc43"],
      ["tokenizer_config.json", 4238, "fe9d73ee297dc8a7f1e8eb8b41d5c123ddfcc838"],
    ],
  },
];
