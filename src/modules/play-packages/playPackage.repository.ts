import type { Types } from 'mongoose';
import { PlayPackageModel, type PlayPackageHydrated } from './playPackage.model';
import type { SessionPricingMode, TieredPricing } from '../../common/constants/pricingModes';
import { getSkip } from '../../common/utils/pagination';

export const playPackageRepository = {
  async findById(id: string): Promise<PlayPackageHydrated | null> {
    return PlayPackageModel.findById(id).exec();
  },

  async create(data: {
    name: string;
    durationMinutes: number;
    price: number;
    pricingMode: SessionPricingMode;
    graceMinutes: number;
    tieredPricing: TieredPricing | null;
    priceGroup: string | null;
    multiChildDiscountEligible: boolean;
    description: string;
    sortOrder: number;
    createdBy: string;
  }): Promise<PlayPackageHydrated> {
    return PlayPackageModel.create({ ...data, updatedBy: data.createdBy });
  },

  async list(
    filter: { isActive?: boolean },
    pagination: { page: number; limit: number },
  ): Promise<{ packages: PlayPackageHydrated[]; total: number }> {
    const mongoFilter: Record<string, unknown> = {};
    if (filter.isActive !== undefined) mongoFilter.isActive = filter.isActive;

    const [packages, total] = await Promise.all([
      PlayPackageModel.find(mongoFilter)
        .sort({ sortOrder: 1, durationMinutes: 1 })
        .skip(getSkip(pagination))
        .limit(pagination.limit)
        .exec(),
      PlayPackageModel.countDocuments(mongoFilter),
    ]);

    return { packages, total };
  },

  /** The other active packages in a best-price group, in display order. */
  async findActiveByPriceGroup(priceGroup: string, excludeId: Types.ObjectId): Promise<PlayPackageHydrated[]> {
    return PlayPackageModel.find({ priceGroup, isActive: true, _id: { $ne: excludeId } })
      .sort({ sortOrder: 1, durationMinutes: 1 })
      .exec();
  },

  async listAllActive(): Promise<PlayPackageHydrated[]> {
    return PlayPackageModel.find({ isActive: true }).sort({ sortOrder: 1, durationMinutes: 1 }).exec();
  },
};
