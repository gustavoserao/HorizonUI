import { getInputs } from './graph.ts';
import type { ApiPrompt, Catalog } from './graph.ts';

const requiredNodes = ['CheckpointLoaderSimple', 'CLIPTextEncode', 'EmptyLatentImage', 'KSampler', 'VAEDecode', 'PreviewImage'];

export interface ImagePrompt {
  model: string;
  prompt: string;
  negative: string;
  width: number;
  height: number;
  seed: number;
}

export function checkpointNames(catalog: Catalog): string[] {
  if (requiredNodes.some((name) => !Object.hasOwn(catalog, name))) return [];
  const choices = getInputs(catalog.CheckpointLoaderSimple).find((input) => input.name === 'ckpt_name')?.choices ?? [];
  return choices.filter((choice): choice is string => typeof choice === 'string' && choice.length > 0);
}

export function buildImagePrompt(catalog: Catalog, options: ImagePrompt): ApiPrompt {
  if (!checkpointNames(catalog).includes(options.model)) throw new Error('Select a checkpoint reported by the local ComfyUI engine.');
  if (!options.prompt.trim()) throw new Error('Describe the image you want to create.');
  if (![options.width, options.height].every((side) => Number.isInteger(side) && side >= 64 && side <= 1536 && side % 8 === 0)) {
    throw new Error('Choose an image size between 64 and 1536 pixels in multiples of eight.');
  }
  if (!Number.isSafeInteger(options.seed) || options.seed < 0) throw new Error('The seed must be a non-negative integer.');
  const sampler = getInputs(catalog.KSampler);
  function pick(name: string, preferred: string): string {
    const choices = sampler.find((item) => item.name === name)?.choices;
    if (choices?.includes(preferred)) return preferred;
    const fallback = choices?.find((choice): choice is string => typeof choice === 'string');
    if (fallback) return fallback;
    throw new Error('The local engine does not report a ' + name + ' for KSampler.');
  }
  return {
    1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: options.model } },
    2: { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: options.prompt.trim() } },
    3: { class_type: 'CLIPTextEncode', inputs: { clip: ['1', 1], text: options.negative.trim() } },
    4: { class_type: 'EmptyLatentImage', inputs: { width: options.width, height: options.height, batch_size: 1 } },
    5: { class_type: 'KSampler', inputs: {
      model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0],
      seed: options.seed, steps: 24, cfg: 7, sampler_name: pick('sampler_name', 'euler'), scheduler: pick('scheduler', 'normal'), denoise: 1,
    } },
    6: { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    7: { class_type: 'PreviewImage', inputs: { images: ['6', 0] } },
  };
}
