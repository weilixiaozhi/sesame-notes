import type { FitnessSpace } from '@prisma/client';
import { CURRENT_CLIENT_LEVEL } from '../../shared/compat/client-level.js';
import { projectPrivateBookPayload } from '../../shared/compat/private-book.js';
import { privateBookSnapshot } from '../private-books/index.js';

/** 健身空间快照按客户端级别投影私有本字段。 */
export const fitnessSpaceSnapshot = (space: FitnessSpace, level = CURRENT_CLIENT_LEVEL) =>
  projectPrivateBookPayload('fitness_space', privateBookSnapshot(space), level);
