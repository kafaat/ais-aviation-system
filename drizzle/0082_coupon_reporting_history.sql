CREATE TABLE `ticket_coupon_history` (
	`id` int AUTO_INCREMENT NOT NULL,
	`couponId` int NOT NULL,
	`tenantId` int,
	`bookingId` int NOT NULL,
	`passengerId` int NOT NULL,
	`flightId` int NOT NULL,
	`ticketNumber` varchar(13) NOT NULL,
	`couponNumber` int NOT NULL,
	`eventKind` enum('created','transition') NOT NULL,
	`previousStatus` enum('O','C','F','R','E','V','unverified','S'),
	`status` enum('O','C','F','R','E','V','unverified','S') NOT NULL,
	`previousFlightId` int,
	`observedAt` timestamp(3) NOT NULL DEFAULT (now()),
	CONSTRAINT `ticket_coupon_history_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `ticket_coupon_history_coupon_time` ON `ticket_coupon_history` (`couponId`,`observedAt`,`id`);--> statement-breakpoint
CREATE INDEX `ticket_coupon_history_tenant_time` ON `ticket_coupon_history` (`tenantId`,`observedAt`,`id`);--> statement-breakpoint
CREATE INDEX `ticket_coupon_history_booking_time` ON `ticket_coupon_history` (`bookingId`,`observedAt`,`id`);
--> statement-breakpoint
CREATE TRIGGER `ticket_coupon_history_insert` AFTER INSERT ON `ticket_coupons` FOR EACH ROW
BEGIN
  INSERT INTO `ticket_coupon_history` (`couponId`,`tenantId`,`bookingId`,`passengerId`,`flightId`,`ticketNumber`,`couponNumber`,`eventKind`,`previousStatus`,`status`,`previousFlightId`,`observedAt`)
  VALUES (NEW.id,(SELECT `tenantId` FROM `bookings` WHERE `id`=NEW.bookingId),NEW.bookingId,NEW.passengerId,NEW.flightId,NEW.ticketNumber,NEW.couponNumber,'created',NULL,NEW.status,NULL,CURRENT_TIMESTAMP(3));
END;
--> statement-breakpoint
CREATE TRIGGER `ticket_coupon_history_update` AFTER UPDATE ON `ticket_coupons` FOR EACH ROW
BEGIN
  IF NOT (NEW.status <=> OLD.status) OR NOT (NEW.flightId <=> OLD.flightId) OR NOT (NEW.bookingId <=> OLD.bookingId) OR NOT (NEW.passengerId <=> OLD.passengerId) OR NOT (NEW.ticketNumber <=> OLD.ticketNumber) OR NOT (NEW.couponNumber <=> OLD.couponNumber) THEN
    INSERT INTO `ticket_coupon_history` (`couponId`,`tenantId`,`bookingId`,`passengerId`,`flightId`,`ticketNumber`,`couponNumber`,`eventKind`,`previousStatus`,`status`,`previousFlightId`,`observedAt`)
    VALUES (NEW.id,(SELECT `tenantId` FROM `bookings` WHERE `id`=NEW.bookingId),NEW.bookingId,NEW.passengerId,NEW.flightId,NEW.ticketNumber,NEW.couponNumber,'transition',OLD.status,NEW.status,OLD.flightId,CURRENT_TIMESTAMP(3));
  END IF;
END;
--> statement-breakpoint
CREATE TRIGGER `ticket_coupon_history_no_update` BEFORE UPDATE ON `ticket_coupon_history` FOR EACH ROW
SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Coupon history observations cannot be rewritten';
--> statement-breakpoint
CREATE TRIGGER `ticket_coupon_history_no_delete` BEFORE DELETE ON `ticket_coupon_history` FOR EACH ROW
BEGIN
  IF EXISTS (SELECT 1 FROM `ticket_coupons` WHERE `id`=OLD.couponId) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Coupon history is retained with its parent coupon';
  END IF;
END;
--> statement-breakpoint
CREATE TRIGGER `ticket_coupon_history_parent_delete` AFTER DELETE ON `ticket_coupons` FOR EACH ROW
DELETE FROM `ticket_coupon_history` WHERE `couponId`=OLD.id;
