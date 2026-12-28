import mongoose, { Document, Model, Schema } from 'mongoose';

/** Appareil Android sur lequel un commerçant est connecté (jeton Firebase Cloud Messaging). */
export interface IDeviceToken extends Document {
  userId: mongoose.Types.ObjectId;
  token: string;
  createdAt: Date;
  updatedAt: Date;
}

const deviceTokenSchema = new Schema<IDeviceToken>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    // Unique : un appareil n'est rattaché qu'au dernier compte connecté.
    token:  { type: String, required: true, unique: true },
  },
  { timestamps: true }
);

const DeviceToken: Model<IDeviceToken> =
  mongoose.models.DeviceToken ?? mongoose.model<IDeviceToken>('DeviceToken', deviceTokenSchema);

export default DeviceToken;
