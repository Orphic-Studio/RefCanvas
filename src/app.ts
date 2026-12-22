import { Interaction } from './canvas/interact';
import { Renderer } from './canvas/render';
import { Scene } from './canvas/scene';
import { toWorld } from './canvas/viewport';

/** Links whose preview is being fetched. */
export const pendingLinks = new Set<string>();

export const scene = new Scene();

export const stage = document.getElementById('stage')!;

export const renderer = new Renderer(
  stage,
  document.getElementById('world')!,
  document.getElementById('overlay') as HTMLCanvasElement,
  scene,
  {
    scene,
    deactivate: (id) => {
      if (renderer.active === id) renderer.deactivate();
    },
    isPending: (id) => pendingLinks.has(id),
  },
);

export let interaction: Interaction;

export function startInteraction(hooks: ConstructorParameters<typeof Interaction>[3]) {
  interaction = new Interaction(stage, renderer, scene, hooks);
}

/** Where to put things added without a pointer position: under the cursor, else the center. */
export function insertionPoint() {
  const p = interaction.pointer;
  return p.inside ? toWorld(renderer.view, p.x, p.y) : centerPoint();
}

export const centerPoint = () => toWorld(renderer.view, renderer.width / 2, renderer.height / 2);
