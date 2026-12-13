import mongoose from 'mongoose';

const clientNutritionPlanGuardSchema = new mongoose.Schema({
    trainerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    clientId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    state: { type: String, enum: ['idle', 'draft', 'active'], required: true, default: 'idle' },
    planId: { type: mongoose.Schema.Types.ObjectId, ref: 'NutritionPlan', default: null },
    assignmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'NutritionPlanAssignment', default: null },
    version: { type: Number, min: 0, default: 0, required: true },
}, { timestamps: true });

clientNutritionPlanGuardSchema.index(
    { trainerId: 1, clientId: 1 },
    { unique: true, name: 'trainerId_1_clientId_1_unique' }
);

const ClientNutritionPlanGuard = mongoose.model('ClientNutritionPlanGuard', clientNutritionPlanGuardSchema);

export default ClientNutritionPlanGuard;
