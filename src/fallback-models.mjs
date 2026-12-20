// src/fallback-models.mjs —— 目录接口失败时的离线兜底模型表（F17）。
//
// 由 scripts/sync-fallback.mjs --write 从活体 GET /api/web/llm/v2/model_catalog 生成（2026-12-22）。
// 上游目录会变：`node scripts/sync-fallback.mjs --check` 对照活体目录，漂移时 --write 重新生成。

export const FALLBACK_SNAPSHOT_AT = "2026-12-22"

export const FALLBACK_MODELS = [
  {
    "id": "raccoon-090dd3",
    "name": "Raccoon-Work",
    "context": 1000000,
    "output": 100000,
    "images": true,
    "reasoning": true,
    "rate": 1,
    "free": false,
    "thinking": {
      "supported": true,
      "canDisable": false,
      "defaultLevel": "level_1",
      "levels": [
        {
          "value": "level_1",
          "label": "Minimal"
        },
        {
          "value": "level_2",
          "label": "Low"
        },
        {
          "value": "level_3",
          "label": "Medium"
        },
        {
          "value": "level_4",
          "label": "High"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  },
  {
    "id": "raccoon-19b265",
    "name": "Raccoon-Work-260817-A",
    "context": 1000000,
    "output": 100000,
    "images": false,
    "reasoning": true,
    "rate": 1,
    "free": false,
    "thinking": {
      "supported": true,
      "canDisable": false,
      "defaultLevel": "level_1",
      "levels": [
        {
          "value": "level_1",
          "label": "Minimal"
        },
        {
          "value": "level_2",
          "label": "Low"
        },
        {
          "value": "level_3",
          "label": "Medium"
        },
        {
          "value": "level_4",
          "label": "High"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  },
  {
    "id": "raccoon-405a1c",
    "name": "Raccoon-Work-260817-B",
    "context": 1000000,
    "output": 100000,
    "images": false,
    "reasoning": true,
    "rate": 1,
    "free": false,
    "thinking": {
      "supported": true,
      "canDisable": false,
      "defaultLevel": "level_1",
      "levels": [
        {
          "value": "level_1",
          "label": "Minimal"
        },
        {
          "value": "level_2",
          "label": "Low"
        },
        {
          "value": "level_3",
          "label": "Medium"
        },
        {
          "value": "level_4",
          "label": "High"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  },
  {
    "id": "sn-sensenova-6-9-flash",
    "name": "SenseNova-6.9-Flash",
    "context": 1000000,
    "output": 100000,
    "images": true,
    "reasoning": true,
    "rate": 0,
    "rateWas": 0.5,
    "free": true,
    "thinking": {
      "supported": true,
      "canDisable": true,
      "defaultLevel": "off",
      "levels": [
        {
          "value": "level_1",
          "label": "Low"
        },
        {
          "value": "level_3",
          "label": "High"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  },
  {
    "id": "sn-sensenova-6-8-flash-lite",
    "name": "SenseNova-6.8-Flash-Lite",
    "context": 262144,
    "output": 65536,
    "images": true,
    "reasoning": true,
    "rate": 0,
    "rateWas": 0.5,
    "free": true,
    "thinking": {
      "supported": true,
      "canDisable": true,
      "defaultLevel": "off",
      "levels": [
        {
          "value": "level_1",
          "label": "Minimal"
        },
        {
          "value": "level_2",
          "label": "Low"
        },
        {
          "value": "level_4",
          "label": "High"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  },
  {
    "id": "sn-minimax-m4",
    "name": "MiniMax-M4",
    "context": 1000000,
    "output": 262144,
    "images": true,
    "reasoning": true,
    "rate": 0.75,
    "rateWas": 1,
    "free": false,
    "thinking": {
      "supported": true,
      "canDisable": false,
      "defaultLevel": "level_1",
      "levels": [
        {
          "value": "level_1",
          "label": "Minimal"
        },
        {
          "value": "level_2",
          "label": "Low"
        },
        {
          "value": "level_3",
          "label": "Medium"
        },
        {
          "value": "level_4",
          "label": "High"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  },
  {
    "id": "sn-glm-5-4",
    "name": "GLM-5.4",
    "context": 1000000,
    "output": 100000,
    "images": true,
    "reasoning": true,
    "rate": 1,
    "free": false,
    "thinking": {
      "supported": true,
      "canDisable": false,
      "defaultLevel": "level_1",
      "levels": [
        {
          "value": "level_1",
          "label": "Minimal"
        },
        {
          "value": "level_3",
          "label": "Medium"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  },
  {
    "id": "sn-kimi-k3-1-pro",
    "name": "Kimi-K3.1-Pro",
    "context": 1000000,
    "output": 100000,
    "images": true,
    "reasoning": true,
    "rate": 1,
    "free": false,
    "thinking": {
      "supported": true,
      "canDisable": false,
      "defaultLevel": "level_1",
      "levels": [
        {
          "value": "level_1",
          "label": "Minimal"
        },
        {
          "value": "level_3",
          "label": "Medium"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  },
  {
    "id": "sn-glm-5-3-flash",
    "name": "GLM-5.3-Flash",
    "context": 1000000,
    "output": 100000,
    "images": true,
    "reasoning": true,
    "rate": 0.2,
    "free": false,
    "thinking": {
      "supported": true,
      "canDisable": false,
      "defaultLevel": "level_1",
      "levels": [
        {
          "value": "level_1",
          "label": "Minimal"
        },
        {
          "value": "level_3",
          "label": "Medium"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  },
  {
    "id": "sn-deepseek-v4-1-flash-1017",
    "name": "DeepSeek-V4.1-Flash-1017",
    "context": 1000000,
    "output": 100000,
    "images": true,
    "reasoning": true,
    "rate": 0.25,
    "rateWas": 0.5,
    "free": false,
    "thinking": {
      "supported": true,
      "canDisable": true,
      "defaultLevel": "off",
      "levels": [
        {
          "value": "level_1",
          "label": "Minimal"
        },
        {
          "value": "level_3",
          "label": "Medium"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  },
  {
    "id": "sn-deepseek-v4-1-flash-1214",
    "name": "DeepSeek-V4.1-Flash-1214",
    "context": 1000000,
    "output": 100000,
    "images": true,
    "reasoning": true,
    "rate": 0.45,
    "rateWas": 0.5,
    "free": false,
    "thinking": {
      "supported": true,
      "canDisable": true,
      "defaultLevel": "off",
      "levels": [
        {
          "value": "level_1",
          "label": "Minimal"
        },
        {
          "value": "level_3",
          "label": "Medium"
        },
        {
          "value": "level_5",
          "label": "Max"
        }
      ]
    }
  }
]
