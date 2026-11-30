-- Reference data required by the application (not demo data).

INSERT INTO package_statuses (code, label, description, stage, sort_order, is_terminal) VALUES
 ('ORDER_CREATED',         'Order Created',              'Order placed; awaiting drop-off or collection to a warehouse', 'order',      10, 0),
 ('RECEIVED_AT_WAREHOUSE', 'Received at Warehouse',      'Package arrived and was checked in at a warehouse',            'warehouse',  20, 0),
 ('STORED',                'Stored at Warehouse',        'Package placed in a storage location',                         'warehouse',  30, 0),
 ('TRANSFER_IN_TRANSIT',   'In Transit (Warehouse Transfer)', 'Package moving between warehouses',                       'warehouse',  35, 0),
 ('ASSIGNED',              'Assigned for Delivery',      'Package assigned to a driver',                                 'delivery',   40, 0),
 ('PICKED_UP',             'Picked Up',                  'Driver collected the package from the warehouse',              'delivery',   50, 0),
 ('IN_TRANSIT',            'In Transit',                 'Package on the way to the destination area',                   'delivery',   60, 0),
 ('OUT_FOR_DELIVERY',      'Out for Delivery',           'Driver is delivering the package today',                       'delivery',   70, 0),
 ('DELIVERED',             'Delivered',                  'Package delivered with proof of delivery',                     'completed',  80, 1),
 ('FAILED_DELIVERY',       'Failed Delivery',            'Delivery attempt was unsuccessful',                            'exception',  90, 0),
 ('RETURN_PENDING',        'Return Pending',             'Package will be returned to the sender',                       'exception', 100, 0),
 ('RETURNED',              'Returned to Sender',         'Package was returned to the sender',                           'completed', 110, 1),
 ('CANCELLED',             'Cancelled',                  'Order was cancelled before processing',                        'completed', 120, 1);

-- Demonstration pricing (fictional; NOT real commercial rates)
INSERT INTO delivery_zones (code, name, base_fee, per_kg_fee, transit_days) VALUES
 ('HKI', 'Hong Kong Island', 38.00, 6.00, 2),
 ('KLN', 'Kowloon',          35.00, 5.00, 2),
 ('NT',  'New Territories',  45.00, 7.00, 3),
 ('ISL', 'Outlying Islands', 80.00, 10.00, 4);

INSERT INTO pricing_settings (setting_key, value, label) VALUES
 ('cross_zone_fee',        15.0000, 'Cross-zone handling fee per package (HK$)'),
 ('express_multiplier',     0.5000, 'Express surcharge as a fraction of delivery charges (0.5 = +50%)'),
 ('fragile_fee',           20.0000, 'Fragile handling fee per package (HK$)'),
 ('fuel_surcharge_rate',    0.0500, 'Fuel surcharge as a fraction of the subtotal (0.05 = 5%)'),
 ('insurance_rate',         0.0100, 'Insurance as a fraction of declared value (0.01 = 1%)'),
 ('volumetric_divisor',  5000.0000, 'Volumetric divisor: L x W x H (cm) / divisor = volumetric kg'),
 ('payment_terms_days',    14.0000, 'Invoice payment terms (days)');

INSERT INTO id_sequences (name, next_value) VALUES
 ('order', 1001), ('package', 100001), ('invoice', 5001), ('delivery', 7001),
 ('transfer', 301), ('return', 41);
