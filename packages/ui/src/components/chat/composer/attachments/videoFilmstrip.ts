import { MAX_SAVED_ATTACHMENT_BYTES } from '@/sync/input-store';
import { canDeliverVideoDirectly } from '@/sync/model-attachment-paths';
import type { ModelMetadata } from '@/types';

export function canSelectFrames(model: ModelMetadata | undefined, size: number) {
    return size > 0 && size <= MAX_SAVED_ATTACHMENT_BYTES &&
        model?.modalities?.input?.some(input => input.toLowerCase() === 'image') && !canDeliverVideoDirectly(model, size);
}
